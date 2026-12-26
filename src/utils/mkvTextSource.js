/**
 * In-band SRT and ASS subtitles for Matroska. webOS gives the page no subtitle track of the file it plays,
 * and a server that can't extract tracks has no Stream.js to answer with. Like the in-band PGS
 * source, this reads the cue index, then fetches only the subtitle blocks around the playhead with
 * range requests and hands them over as Jellyfin style track events. An ASS line also carries its
 * Dialogue entry, which with the track's own header makes a script libass can draw. Tizen reads
 * tracks this way when an Emby server can't extract them.
 */

import {ID, decodeFrame, forEachChild, parseCues, parseHeader, readElementHeader, readUint, readVint} from './mkvPgsSource';
import {assLineText} from './subtitleText';
import {normalizeLanguageCode} from './audioLanguage';

const SRT_CODEC_IDS = ['S_TEXT/UTF8'];
const ASS_CODEC_IDS = ['S_TEXT/ASS', 'S_TEXT/SSA', 'S_ASS', 'S_SSA'];
const SUBTITLE_TRACK_TYPE = 17;
const HEAD_BYTES = 64 * 1024;
// An SRT block group is a few hundred bytes, so one request almost always holds all of it.
const BLOCK_PROBE_BYTES = 1024;
const LOOKAHEAD_MS = 30000;
const POLL_INTERVAL_MS = 500;
const READ_CONCURRENCY = 4;
const FETCH_ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;
const FETCH_TIMEOUT_MS = 10000;
// Far above anything real (the biggest cue index seen was 1.7 MB), so only a corrupt size trips them.
const MAX_CUES_BYTES = 16 * 1024 * 1024;
const MAX_BLOCK_BYTES = 64 * 1024;
const MAX_TRACKS_BYTES = 8 * 1024 * 1024;
// Blocks this close together come in one request, which a script with many lines at once needs.
const GROUP_GAP_BYTES = 16 * 1024;
const GROUP_MAX_BYTES = 256 * 1024;
const FONT_HEAD_BYTES = 1024;
const MAX_FONTS_BYTES = 32 * 1024 * 1024;
const FONT_NAME = /\.(ttf|otf|ttc|otc)$/i;
const FONT_MIME = /font|truetype|opentype|sfnt/i;
// Only a SimpleBlock lacks a duration, and SRT muxers write a BlockGroup with one.
const DEFAULT_DURATION_MS = 3000;
const TICKS_PER_MS = 10000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const assTime = (ms) => {
	const cs = Math.max(0, Math.round(ms / 10));
	const two = (value) => String(value).padStart(2, '0');
	return `${Math.floor(cs / 360000)}:${two(Math.floor(cs / 6000) % 60)}:${two(Math.floor(cs / 100) % 60)}.${two(cs % 100)}`;
};

// A block holds ReadOrder, Layer, then the fields of a Dialogue entry after its two times.
export const assDialogue = (payload, startMs, endMs) => {
	const fields = payload.replace(/\0+$/, '').replace(/\r?\n/g, '\\N').split(',');
	if (fields.length < 9) return null;
	const text = fields.slice(8).join(',');
	return {
		order: parseInt(fields[0], 10) || 0,
		dialogue: `Dialogue: ${parseInt(fields[1], 10) || 0},${assTime(startMs)},${assTime(endMs)},${fields.slice(2, 8).join(',')},${text}`,
		text: assLineText(text)
	};
};

const EVENTS_HEAD = '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';

// The track's own header with the lines read so far. Its Events section goes, since a Format line in
// it can name another order than the one the blocks always use.
export const assScript = (header, lines) => {
	const head = header.replace(/\0+$/, '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
		.replace(/^\[Events\][^\n]*(?:\n(?!\[)[^\n]*)*\n?/gim, '');
	return `${head.replace(/\s+$/, '')}\n\n${EVENTS_HEAD}${lines.slice().sort((a, b) => a.order - b.order).map((line) => line.dialogue).join('\n')}\n`;
};

const concat = (first, second) => {
	const out = new Uint8Array(first.length + second.length);
	out.set(first, 0);
	out.set(second, first.length);
	return out;
};

// The last cue at or before nowMs, or the first cue when none is. parseCues keeps them in time
// order, so it's found by halving.
export const windowStart = (cues, msPerUnit, nowMs) => {
	let lo = 1;
	let hi = cues.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (cues[mid].time * msPerUnit <= nowMs) lo = mid + 1;
		else hi = mid;
	}
	return lo - 1;
};

/**
 * Read one embedded SRT track of a Matroska file near the playhead.
 *
 * `subtitleOrdinal` is the track's position among the file's subtitle tracks, the same
 * mapping the PGS source uses. `ready` resolves false when the track can't be read this
 * way, so the caller can fall back to asking the server for it.
 *
 * `fontsOnly` reads attachments for a server script without opening a track or polling for lines.
 * `ass` accepts ASS tracks too. `gentle` is for a TV whose own player reads the same address: it
 * keeps the ranges out of the HTTP cache, asks for fewer at a time and refills in batches.
 */
export const createInBandTextSource = ({streamUrl, subtitleOrdinal, language, getTime, onEvents, ass = false, gentle = false, fontsOnly = false, fetchTimeoutMs = FETCH_TIMEOUT_MS}) => {
	const concurrency = gentle ? 2 : READ_CONCURRENCY;
	let isAss = false;
	let track = null;
	let assHeader = '';
	let disposed = false;
	let header = null;
	let trackNumber = 0;
	let msPerUnit = 1;
	let cues = [];
	const loaded = new Set();
	const clusterDataOffsets = new Map();
	const decoder = new TextDecoder('utf-8');
	let fileSize = null;

	const requestRange = async (start, end, signal) => {
		if (fileSize !== null) {
			if (start >= fileSize) throw Object.assign(new Error('range outside file'), {status: 416});
			end = Math.min(end, fileSize - 1);
		}
		const response = await fetch(streamUrl, {headers: {Range: `bytes=${start}-${end}`}, signal, ...(gentle ? {cache: 'no-store'} : null)});
		if (response.status === 206) {
			// Content-Length describes the slice. Only Content-Range gives the whole file's size.
			if (fileSize === null) {
				const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers?.get?.('Content-Range') || '');
				if (range && +range[1] === start && +range[2] >= start && +range[2] < +range[3] && Number.isSafeInteger(+range[3])) fileSize = +range[3];
			}
			return new Uint8Array(await response.arrayBuffer());
		}
		if (response.body) response.body.cancel().catch(() => {});
		// A 200 here is the whole file, which would also make every offset wrong.
		throw Object.assign(new Error(`range request not honored: ${response.status}`), {status: response.status});
	};

	// One deadline covers the body as well as the headers, since a body that stalls hangs as
	// surely as a server that never answers. Aborting also frees the connection, where the TV can.
	const requestWithDeadline = (start, end) => new Promise((resolve, reject) => {
		const controller = typeof AbortController === 'undefined' ? null : new AbortController();
		const timer = setTimeout(() => {
			if (controller) controller.abort();
			reject(new Error('range request timed out'));
		}, fetchTimeoutMs);
		requestRange(start, end, controller?.signal).then((value) => {
			clearTimeout(timer);
			resolve(value);
		}, (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});

	// Network errors, timeouts and 5xx are retried, and marked transient once retries run out.
	const fetchRange = async (start, end) => {
		for (let attempt = 1; ; attempt++) {
			try {
				return await requestWithDeadline(start, end);
			} catch (err) {
				const transient = !(err.status < 500);
				if (!transient || disposed) throw err;
				if (attempt >= FETCH_ATTEMPTS) throw Object.assign(err, {transient});
			}
			await delay(RETRY_DELAY_MS);
		}
	};

	const readCues = async () => {
		const start = header.segmentDataOffset + header.cuesOffset;
		// A 206 that overshoots EOF can fail on the TV while reading its body. If CORS hides
		// the size, read just the Cues ID and size (4 + up to 8 bytes), then its exact payload.
		const probe = fileSize === null ? 12 : HEAD_BYTES;
		let bytes = await fetchRange(start, start + probe - 1);
		const cuesHeader = readElementHeader(bytes, 0);
		if (!cuesHeader || cuesHeader.id !== ID.Cues) return [];
		if (cuesHeader.size > MAX_CUES_BYTES) throw new Error(`cue index too large: ${cuesHeader.size}`);
		const end = cuesHeader.headerLength + cuesHeader.size;
		if (end > bytes.length) bytes = concat(bytes, await fetchRange(start + bytes.length, start + end - 1));
		return parseCues(bytes, cuesHeader.headerLength, cuesHeader.size, trackNumber);
	};

	const clusterDataOffset = async (clusterPosition) => {
		if (clusterDataOffsets.has(clusterPosition)) return clusterDataOffsets.get(clusterPosition);
		const clusterStart = header.segmentDataOffset + clusterPosition;
		const clusterHeader = readElementHeader(await fetchRange(clusterStart, clusterStart + 15), 0);
		if (!clusterHeader || clusterHeader.id !== ID.Cluster) throw new Error(`no cluster at ${clusterStart}`);
		const value = clusterStart + clusterHeader.headerLength;
		clusterDataOffsets.set(clusterPosition, value);
		return value;
	};

	// One block out of bytes read from `at` in the file, asking for the rest of it when it runs past them.
	const readEvent = async (cue, blockStart, buffer, at) => {
		let bytes = buffer.subarray(blockStart - at);
		const element = readElementHeader(bytes, 0);
		if (!element || (element.id !== ID.BlockGroup && element.id !== ID.SimpleBlock)) throw new Error(`no subtitle block at ${blockStart}`);
		if (element.size > MAX_BLOCK_BYTES) throw new Error(`subtitle block too large at ${blockStart}`);
		const elementEnd = element.headerLength + element.size;
		if (elementEnd > bytes.length) bytes = concat(bytes, await fetchRange(blockStart + bytes.length, blockStart + elementEnd - 1));

		let bodyStart = element.headerLength;
		let bodyEnd = elementEnd;
		let durationMs = DEFAULT_DURATION_MS;
		if (element.id === ID.BlockGroup) {
			bodyStart = null;
			forEachChild(bytes, element.headerLength, elementEnd, (child, childBody) => {
				if (child.id === ID.Block && bodyStart === null) {
					bodyStart = childBody;
					bodyEnd = childBody + child.size;
				} else if (child.id === ID.BlockDuration) {
					durationMs = readUint(bytes, childBody, child.size) * msPerUnit;
				}
			});
			if (bodyStart === null) throw new Error(`no block in group at ${blockStart}`);
		}

		// The body is the track number, a signed 16 bit timecode, one flags byte, then the text.
		const trackVint = readVint(bytes, bodyStart, true);
		if (!trackVint || trackVint.value !== trackNumber) throw new Error(`wrong track at ${blockStart}`);
		const flagsOffset = bodyStart + trackVint.length + 2;
		if (flagsOffset >= bodyEnd || bytes[flagsOffset] & 0x06) throw new Error(`unreadable subtitle block at ${blockStart}`);

		const startMs = cue.time * msPerUnit;
		const payload = decoder.decode(decodeFrame(bytes.subarray(flagsOffset + 1, bodyEnd), track.compressionAlgorithm, track.compressionSettings));
		const line = isAss ? assDialogue(payload, startMs, startMs + durationMs) : null;
		if (isAss && !line) throw new Error(`unreadable ASS line at ${blockStart}`);
		return {
			StartPositionTicks: Math.round(startMs * TICKS_PER_MS),
			EndPositionTicks: Math.round((startMs + durationMs) * TICKS_PER_MS),
			Text: line ? line.text : payload.trim(),
			...(line ? {order: line.order, dialogue: line.dialogue} : null)
		};
	};

	// Cues whose blocks sit close together in one cluster, read with one request.
	const readGroup = async (group) => {
		const base = await clusterDataOffset(cues[group[0]].clusterPosition);
		const from = base + cues[group[0]].relativePosition;
		const buffer = await fetchRange(from, base + cues[group[group.length - 1]].relativePosition + BLOCK_PROBE_BYTES - 1);
		return Promise.all(group.map((index) => {
			const cue = cues[index];
			return readEvent(cue, base + cue.relativePosition, buffer, from).catch((err) => {
				if (err.transient) throw err;
				console.warn('[mkvTextSource] Skipped an in-band subtitle:', err);
				return null;
			});
		}));
	};

	const inGroups = (picked) => {
		const groups = [];
		let group = null;
		for (const index of picked) {
			const cue = cues[index];
			const last = group && cues[group[group.length - 1]];
			if (last && last.clusterPosition === cue.clusterPosition && cue.relativePosition >= last.relativePosition &&
				cue.relativePosition - last.relativePosition <= GROUP_GAP_BYTES && cue.relativePosition - cues[group[0]].relativePosition <= GROUP_MAX_BYTES) group.push(index);
			else groups.push(group = [index]);
		}
		return groups;
	};

	const prepare = async () => {
		let head = await fetchRange(0, HEAD_BYTES - 1);
		header = parseHeader(head);
		if (fontsOnly) return header.attachmentsOffset !== null;
		// Several ASS headers can be longer than the first read.
		if (header.tracksEnd > head.length && header.tracksEnd <= MAX_TRACKS_BYTES) {
			head = concat(head, await fetchRange(head.length, header.tracksEnd - 1));
			header = parseHeader(head);
		}
		if (header.cuesOffset === null) return false;
		track = header.tracks.filter((entry) => entry.type === SUBTITLE_TRACK_TYPE)[subtitleOrdinal];
		if (!track || track.unsupportedEncoding || ![null, 0, 3].includes(track.compressionAlgorithm)) return false;
		isAss = ass && ASS_CODEC_IDS.includes(track.codec);
		if (!isAss && !SRT_CODEC_IDS.includes(track.codec)) return false;
		if (isAss) {
			if (!track.codecPrivate) return false;
			assHeader = decoder.decode(track.privateCompressed ? decodeFrame(track.codecPrivate, track.compressionAlgorithm ?? 0, track.compressionSettings) : track.codecPrivate);
			if (!/\[Script Info\]/i.test(assHeader)) return false;
		}
		// The ordinal is all that ties the server's stream to the file's track, so a language
		// that disagrees means the two orders differ.
		const wanted = normalizeLanguageCode(language);
		const found = normalizeLanguageCode(track.language);
		if (wanted && found && wanted !== found) return false;
		trackNumber = track.number;
		msPerUnit = header.timestampScale / 1000000;
		cues = await readCues();
		return cues.length > 0 && cues.every((cue) => cue.relativePosition !== null);
	};

	// The window starts at the last cue at or before the playhead, which is the line on screen there.
	// ASS lines overlap, so a sign that came up a while before it still counts.
	const unloadedInWindow = (nowMs) => {
		const first = windowStart(cues, msPerUnit, isAss ? nowMs - LOOKAHEAD_MS : nowMs);
		const picked = [];
		let due = !gentle;
		for (let i = first; i < cues.length; i++) {
			const at = cues[i].time * msPerUnit;
			if (at > nowMs + LOOKAHEAD_MS) break;
			if (loaded.has(i)) continue;
			if (at <= nowMs + LOOKAHEAD_MS / 2) due = true;
			picked.push(i);
		}
		return due ? inGroups(picked).slice(0, concurrency) : [];
	};

	const run = async () => {
		while (!disposed) {
			const time = getTime();
			const groups = unloadedInWindow((Number.isFinite(time) ? time : 0) * 1000);
			if (!groups.length) {
				await delay(POLL_INTERVAL_MS);
				continue;
			}
			groups.forEach((group) => group.forEach((index) => loaded.add(index)));
			let networkFailed = false;
			const events = [].concat(...await Promise.all(groups.map((group) => readGroup(group).catch((err) => {
				// A block that can't be read is skipped for good, one the network lost is tried again.
				if (err.transient) {
					group.forEach((index) => loaded.delete(index));
					networkFailed = true;
				} else {
					console.warn('[mkvTextSource] Skipped in-band subtitles:', err);
				}
				return [];
			})))).filter((event) => event && (event.Text || event.dialogue));
			if (!disposed && events.length) onEvents(events);
			if (networkFailed) await delay(POLL_INTERVAL_MS);
		}
	};

	// The fonts attached to the file, up to maxBytes in all and until deadlineMs is up. A font that
	// can't be read is left out, since the script still draws without it.
	const readFonts = async (deadlineMs, maxBytes = MAX_FONTS_BYTES) => {
		const fonts = [];
		if (!header || header.attachmentsOffset === null) return fonts;
		const until = Date.now() + deadlineMs;
		try {
			const start = header.segmentDataOffset + header.attachmentsOffset;
			const list = readElementHeader(await fetchRange(start, start + 15), 0);
			if (!list || list.id !== ID.Attachments) return fonts;
			const end = start + list.headerLength + list.size;
			let total = 0;
			for (let at = start + list.headerLength; at < end && !disposed && Date.now() < until;) {
				const bytes = await fetchRange(at, Math.min(end, at + FONT_HEAD_BYTES) - 1);
				const file = readElementHeader(bytes, 0);
				if (!file) break;
				const from = at;
				at += file.headerLength + file.size;
				if (file.id !== ID.AttachedFile) continue;
				let name = '';
				let mime = '';
				let data = null;
				forEachChild(bytes, file.headerLength, Math.min(bytes.length, file.headerLength + file.size), (child, childBody) => {
					if (child.id === ID.FileName) name = decoder.decode(bytes.subarray(childBody, childBody + child.size));
					else if (child.id === ID.FileMimeType) mime = decoder.decode(bytes.subarray(childBody, childBody + child.size));
					else if (child.id === ID.FileData) data = {start: from + childBody, size: child.size};
				});
				if (!data || !(FONT_NAME.test(name) || FONT_MIME.test(mime)) || total + data.size > maxBytes) continue;
				const font = await Promise.race([
					fetchRange(data.start, data.start + data.size - 1).catch(() => null),
					delay(Math.max(0, until - Date.now())).then(() => null)
				]);
				if (!font) continue;
				total += font.length;
				fonts.push({name, bytes: font});
			}
		} catch (err) {
			console.warn('[mkvTextSource] Couldn\'t read the attached fonts:', err);
		}
		return fonts;
	};

	const ready = prepare().catch((err) => {
		console.warn('[mkvTextSource] Couldn\'t open the in-band subtitle track:', err);
		return false;
	});
	ready.then((ok) => {
		if (ok && !fontsOnly) run();
	});

	return {
		ready,
		readFonts,
		get isAss() {
			return isAss;
		},
		script: (events) => assScript(assHeader, events),
		dispose() {
			disposed = true;
			cues = [];
			clusterDataOffsets.clear();
		}
	};
};
