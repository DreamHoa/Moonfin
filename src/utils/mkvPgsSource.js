/**
 * In-band PGS source for Matroska. webOS exposes only the audio and video tracks of a container, so
 * an embedded PGS track is invisible to the page, and having the server extract a whole remux into
 * a sidecar .sup reads the entire file before the first subtitle shows. This reads the subtitle out
 * of the file the player is already streaming instead: the cue index gives the byte offset of every
 * access unit, so the ones near the playhead take a few small range requests, and each is
 * repackaged into the .sup framing libpgs parses.
 */

import {unzlibSync} from 'fflate';

export const ID = {
	Segment: 0x18538067,
	SeekHead: 0x114d9b74,
	Seek: 0x4dbb,
	SeekID: 0x53ab,
	SeekPosition: 0x53ac,
	Info: 0x1549a966,
	TimestampScale: 0x2ad7b1,
	Tracks: 0x1654ae6b,
	TrackEntry: 0xae,
	TrackNumber: 0xd7,
	TrackType: 0x83,
	CodecID: 0x86,
	CodecPrivate: 0x63a2,
	Language: 0x22b59c,
	LanguageIETF: 0x22b59d,
	ContentEncodings: 0x6d80,
	ContentEncoding: 0x6240,
	ContentEncodingScope: 0x5032,
	ContentEncodingType: 0x5033,
	ContentCompression: 0x5034,
	ContentCompAlgo: 0x4254,
	ContentCompSettings: 0x4255,
	Cues: 0x1c53bb6b,
	CuePoint: 0xbb,
	CueTime: 0xb3,
	CueTrackPositions: 0xb7,
	CueTrack: 0xf7,
	CueClusterPosition: 0xf1,
	CueRelativePosition: 0xf0,
	Cluster: 0x1f43b675,
	BlockGroup: 0xa0,
	Block: 0xa1,
	BlockDuration: 0x9b,
	SimpleBlock: 0xa3,
	Attachments: 0x1941a469,
	AttachedFile: 0x61a7,
	FileName: 0x466e,
	FileMimeType: 0x4660,
	FileData: 0x465c
};

const PGS_CODEC_ID = 'S_HDMV/PGS';
const PGS_END_SEGMENT = 0x80;
// Palette, object, presentation composition, window and end of display set.
const PGS_SEGMENT_TYPES = [0x14, 0x15, 0x16, 0x17, PGS_END_SEGMENT];
const SUBTITLE_TRACK_TYPE = 17;
const SUP_FRAME_HEADER_BYTES = 10;
const SUP_PTS_UNITS_PER_MS = 90;
const HEAD_BYTES = 64 * 1024;
// Most display sets fit in one bounded read, saving a second round trip.
const BLOCK_PROBE_BYTES = 32 * 1024;
const MAX_CUES_PER_BATCH = 64;
const READ_CONCURRENCY = 4;
const POLL_INTERVAL_MS = 100;
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 8000;
const RETRY_DELAY_MS = 500;
// How far the cursor can fall behind the playhead before it counts as a seek forward.
const FORWARD_JUMP_MS = 5000;
const RESTART_TOLERANCE_MS = 1000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const readVint = (bytes, offset, stripMarker) => {
	const first = bytes[offset];
	if (first === undefined) return null;
	let length = 1;
	let mask = 0x80;
	while (length <= 8 && !(first & mask)) {
		mask >>= 1;
		length++;
	}
	if (length > 8) return null;
	let value = stripMarker ? first & (mask - 1) : first;
	for (let i = 1; i < length; i++) {
		if (bytes[offset + i] === undefined) return null;
		value = value * 256 + bytes[offset + i];
	}
	return {value, length, unknown: stripMarker ? value === (2 ** (7 * length) - 1) : false};
};

export const readElementHeader = (bytes, offset) => {
	const id = readVint(bytes, offset, false);
	if (!id) return null;
	const size = readVint(bytes, offset + id.length, true);
	if (!size) return null;
	return {
		id: id.value,
		headerLength: id.length + size.length,
		size: size.value,
		unknownSize: size.unknown
	};
};

export const readUint = (bytes, offset, length) => {
	let value = 0;
	for (let i = 0; i < length; i++) value = value * 256 + bytes[offset + i];
	return value;
};

const readString = (bytes, offset, length) => {
	let out = '';
	for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
	return out.replace(/\0+$/, '');
};

/**
 * Walk the children of a master element. An element whose body runs past `end` is still
 * handed to `visit`, because the top level Segment always does, but the walk stops there.
 */
export const forEachChild = (bytes, start, end, visit) => {
	let offset = start;
	while (offset < end) {
		const header = readElementHeader(bytes, offset);
		if (!header) return;
		visit(header, offset + header.headerLength);
		if (header.unknownSize) return;
		if (offset + header.headerLength + header.size > end) return;
		offset += header.headerLength + header.size;
	}
};

/**
 * Parse a Tracks element into `{number, type, codec, language, compressionAlgorithm, compressionSettings,
 * unsupportedEncoding}` entries. The compression fields are only set when the compression applies to frames.
 */
const parseTracks = (bytes, start, size) => {
	const tracks = [];
	forEachChild(bytes, start, start + size, (header, bodyStart) => {
		if (header.id !== ID.TrackEntry) return;
		const track = {
			number: 0,
			type: 0,
			codec: '',
			language: '',
			compressionAlgorithm: null,
			compressionSettings: null,
			unsupportedEncoding: false,
			codecPrivate: null,
			privateCompressed: false
		};
		let encodingCount = 0;
		forEachChild(bytes, bodyStart, bodyStart + header.size, (child, childBody) => {
			switch (child.id) {
				case ID.TrackNumber:
					track.number = readUint(bytes, childBody, child.size);
					break;
				case ID.TrackType:
					track.type = readUint(bytes, childBody, child.size);
					break;
				case ID.CodecID:
					track.codec = readString(bytes, childBody, child.size);
					break;
				case ID.CodecPrivate:
					track.codecPrivate = bytes.slice(childBody, childBody + child.size);
					break;
				case ID.Language:
					if (!track.language) track.language = readString(bytes, childBody, child.size);
					break;
				// The IETF tag is the newer of the two and wins when both are set.
				case ID.LanguageIETF:
					track.language = readString(bytes, childBody, child.size);
					break;
				case ID.ContentEncodings:
					forEachChild(bytes, childBody, childBody + child.size, (encoding, encodingBody) => {
						if (encoding.id !== ID.ContentEncoding) return;
						encodingCount++;
						// Spec defaults: a compression, applied to every frame, zlib unless ContentCompAlgo
						// says otherwise. Header stripping carries the removed prefix in ContentCompSettings.
						let type = 0;
						let scope = 1;
						let algorithm = null;
						let settings = null;
						forEachChild(bytes, encodingBody, encodingBody + encoding.size, (field, fieldBody) => {
							if (field.id === ID.ContentEncodingType) {
								type = readUint(bytes, fieldBody, field.size);
							} else if (field.id === ID.ContentEncodingScope) {
								scope = readUint(bytes, fieldBody, field.size);
							} else if (field.id === ID.ContentCompression) {
								algorithm = 0;
								forEachChild(bytes, fieldBody, fieldBody + field.size, (compression, compressionBody) => {
									if (compression.id === ID.ContentCompAlgo) {
										algorithm = readUint(bytes, compressionBody, compression.size);
									} else if (compression.id === ID.ContentCompSettings) {
										settings = bytes.slice(compressionBody, compressionBody + compression.size);
									}
								});
							}
						});
						// Encryption, or a compression entry missing its ContentCompression, can't be undone here.
						if (type !== 0 || algorithm === null) {
							track.unsupportedEncoding = true;
						} else {
							if (scope & 1) {
								track.compressionAlgorithm = algorithm;
								track.compressionSettings = settings;
							}
							if (scope & 2) track.privateCompressed = true;
						}
					});
					// Chained encodings have to be undone in order, which this doesn't do.
					if (encodingCount > 1) track.unsupportedEncoding = true;
					break;
				default:
					break;
			}
		});
		tracks.push(track);
	});
	return tracks;
};

/** Parse a Cues element into sorted cue points, optionally filtered to one track. */
export const parseCues = (bytes, start, size, trackNumber = null) => {
	const cues = [];
	forEachChild(bytes, start, start + size, (header, bodyStart) => {
		if (header.id !== ID.CuePoint) return;
		let time = 0;
		const positions = [];
		forEachChild(bytes, bodyStart, bodyStart + header.size, (child, childBody) => {
			if (child.id === ID.CueTime) {
				time = readUint(bytes, childBody, child.size);
			} else if (child.id === ID.CueTrackPositions) {
				let track = 0;
				let clusterPosition = 0;
				// Optional in the spec. Left null when missing, since zero is a real position.
				let relativePosition = null;
				forEachChild(bytes, childBody, childBody + child.size, (field, fieldBody) => {
					if (field.id === ID.CueTrack) track = readUint(bytes, fieldBody, field.size);
					else if (field.id === ID.CueClusterPosition) clusterPosition = readUint(bytes, fieldBody, field.size);
					else if (field.id === ID.CueRelativePosition) relativePosition = readUint(bytes, fieldBody, field.size);
				});
				positions.push({track, clusterPosition, relativePosition});
			}
		});
		for (const position of positions) {
			// A cue point whose positions element was cut short by the buffer reads back as track
			// zero, which isn't a track number any file can hold.
			if (position.track > 0 && (trackNumber === null || position.track === trackNumber)) {
				cues.push({time, clusterPosition: position.clusterPosition, relativePosition: position.relativePosition});
			}
		}
	});
	cues.sort((a, b) => a.time - b.time);
	return cues;
};

/** Parse the file header: segment data offset, timestamp scale, tracks and cue position. */
export const parseHeader = (bytes) => {
	const header = {segmentDataOffset: 0, segmentEnd: Infinity, timestampScale: 1000000, tracks: [], tracksEnd: 0, cuesOffset: null, attachmentsOffset: null};
	forEachChild(bytes, 0, bytes.length, (element, bodyStart) => {
		if (element.id !== ID.Segment || element.unknownSize) return;
		header.segmentDataOffset = bodyStart;
		const segmentEnd = header.segmentEnd = bodyStart + element.size;
		forEachChild(bytes, bodyStart, Math.min(segmentEnd, bytes.length), (child, childBody) => {
			if (child.id === ID.SeekHead) {
				forEachChild(bytes, childBody, childBody + child.size, (seek, seekBody) => {
					if (seek.id !== ID.Seek) return;
					let seekId = 0;
					let seekPosition = null;
					forEachChild(bytes, seekBody, seekBody + seek.size, (field, fieldBody) => {
						if (field.id === ID.SeekID) seekId = readUint(bytes, fieldBody, field.size);
						else if (field.id === ID.SeekPosition) seekPosition = readUint(bytes, fieldBody, field.size);
					});
					if (seekId === ID.Cues && seekPosition !== null) header.cuesOffset = seekPosition;
					if (seekId === ID.Attachments && seekPosition !== null) header.attachmentsOffset = seekPosition;
				});
			} else if (child.id === ID.Info) {
				forEachChild(bytes, childBody, childBody + child.size, (field, fieldBody) => {
					if (field.id === ID.TimestampScale) header.timestampScale = readUint(bytes, fieldBody, field.size);
				});
			} else if (child.id === ID.Tracks) {
				header.tracks = parseTracks(bytes, childBody, child.size);
				header.tracksEnd = childBody + child.size;
			}
		});
	});
	return header;
};

/**
 * Wrap one PGS segment in a .sup frame: a ten byte header, "PG" then the 90kHz
 * presentation and decode timestamps, followed by the segment verbatim. This is the
 * framing ffmpeg writes, so the stream is interchangeable with an extracted .sup.
 */
const supFrame = (ptsMs, segment) => {
	const frame = new Uint8Array(SUP_FRAME_HEADER_BYTES + segment.length);
	frame[0] = 0x50;
	frame[1] = 0x47;
	const pts = Math.round(ptsMs * SUP_PTS_UNITS_PER_MS) >>> 0;
	frame[2] = (pts >>> 24) & 0xff;
	frame[3] = (pts >>> 16) & 0xff;
	frame[4] = (pts >>> 8) & 0xff;
	frame[5] = pts & 0xff;
	frame[6] = frame[2];
	frame[7] = frame[3];
	frame[8] = frame[4];
	frame[9] = frame[5];
	frame.set(segment, SUP_FRAME_HEADER_BYTES);
	return frame;
};

const accessUnitToSup = (ptsMs, payload) => {
	const frames = [];
	let offset = 0;
	while (offset + 3 <= payload.length) {
		const length = (payload[offset + 1] << 8) | payload[offset + 2];
		if (offset + 3 + length > payload.length) break;
		frames.push(supFrame(ptsMs, payload.subarray(offset, offset + 3 + length)));
		offset += 3 + length;
	}
	return frames;
};

const concat = (chunks) => {
	const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
};

// Synchronous, so libpgs can be fed the same way on every webOS version. The input is the exact
// Matroska block payload.
const inflate = (bytes) => unzlibSync(bytes);

/** Undo a track's frame compression: zlib, or a stripped prefix. Anything else throws. */
export const decodeFrame = (bytes, algorithm, settings) => {
	if (algorithm === null) return bytes;
	if (algorithm === 0) return inflate(bytes);
	if (algorithm === 3) return settings?.length ? concat([settings, bytes]) : bytes;
	throw new Error(`unsupported compression ${algorithm}`);
};

/**
 * Create a source of .sup bytes for one embedded PGS track of a Matroska file.
 *
 * `subtitleOrdinal` is the position of the wanted track among the container's subtitle
 * tracks, which is how a Jellyfin subtitle stream maps onto a Matroska track number.
 * `getTime` and `startTime` are the time libpgs draws at, in seconds, which is the video
 * time plus its offset. The source verifies decoder context before it reports ready, so a
 * track that isn't PGS or a layout this reader gets wrong shows up as a fallback rather
 * than as missing or garbage subtitles.
 */
export const createInBandPgsSource = ({streamUrl, subtitleOrdinal, getTime, startTime = 0, lookaheadSeconds = 15, indexCache}) => {
	if (!streamUrl || typeof subtitleOrdinal !== 'number' || subtitleOrdinal < 0 || typeof ReadableStream !== 'function') return null;

	let header = null;
	let trackNumber = 0;
	let timestampScale = 1;
	let cues = [];
	let nextCue = 0;
	// Where the data handed to libpgs starts. It can't take anything earlier once it has later.
	let servedFromMs = 0;
	let disposed = false;
	let compressionAlgorithm = null;
	let compressionSettings = null;
	const clusterDataOffsets = new Map();
	const pending = new Set();
	const unitReads = new Map();
	const failedCues = new Set();
	let lastDeliveredCue = -1;
	const dispose = () => {
		disposed = true;
		for (const cancel of pending) cancel();
		unitReads.clear();
		failedCues.clear();
		clusterDataOffsets.clear();
		cues = [];
	};

	const cueMs = (index) => cues[index].time * timestampScale;

	// An answer that isn't read keeps downloading, and a 200 here is the whole file.
	const discard = (response) => {
		if (response.body) response.body.cancel().catch(() => {});
	};

	// The native player reads this same URL. Keep concurrent subtitle ranges out of
	// the TV's HTTP cache and bound the body read as well as the response headers.
	const readRange = async (start, end, signal) => {
		const response = await fetch(streamUrl, {headers: {Range: `bytes=${start}-${end}`}, cache: 'no-store', signal});
		if (disposed || signal?.aborted || response.status !== 206) {
			discard(response);
			throw Object.assign(new Error(`range request not honored: ${response.status}`), {status: response.status});
		}
		return new Uint8Array(await response.arrayBuffer());
	};

	const fetchRange = async (start, end) => {
		for (let attempt = 1; !disposed; attempt++) {
			const controller = typeof AbortController === 'undefined' ? null : new AbortController();
			let cancel;
			const deadline = new Promise((_, reject) => {
				cancel = () => {
					reject(new Error(disposed ? 'PGS source disposed' : 'PGS range timed out'));
					controller?.abort();
				};
			});
			pending.add(cancel);
			const timer = setTimeout(cancel, FETCH_TIMEOUT_MS);
			try {
				return await Promise.race([readRange(start, end, controller?.signal), deadline]);
			} catch (err) {
				// A 200 is the whole file. Only retry transport failures and 5xx.
				if (disposed || err.status < 500 || attempt >= FETCH_ATTEMPTS) throw err;
			} finally {
				clearTimeout(timer);
				pending.delete(cancel);
			}
			await delay(RETRY_DELAY_MS);
		}
		throw new Error('PGS source disposed');
	};

	const readCues = async (offset) => {
		const start = header.segmentDataOffset + offset;
		// Some TVs drop the body of a range that runs past the end of the file, and the index is often the last thing in it.
		let bytes = await fetchRange(start, Math.min(start + HEAD_BYTES, header.segmentEnd) - 1);
		const headerOfCues = readElementHeader(bytes, 0);
		if (!headerOfCues || headerOfCues.id !== ID.Cues) return [];
		const end = headerOfCues.headerLength + headerOfCues.size;
		if (end > bytes.length) {
			const tail = await fetchRange(start + bytes.length, start + end - 1);
			bytes = concat([bytes, tail]);
		}
		return parseCues(bytes, headerOfCues.headerLength, headerOfCues.size, trackNumber);
	};

	const clusterDataOffset = async (clusterPosition) => {
		const cached = clusterDataOffsets.get(clusterPosition);
		if (cached !== undefined) return cached;
		const lookup = (async () => {
			const clusterStart = header.segmentDataOffset + clusterPosition;
			const clusterHeader = readElementHeader(await fetchRange(clusterStart, clusterStart + 15), 0);
			if (!clusterHeader || clusterHeader.id !== ID.Cluster) throw new Error(`no cluster at ${clusterStart}`);
			return clusterStart + clusterHeader.headerLength;
		})();
		clusterDataOffsets.set(clusterPosition, lookup);
		try {
			return await lookup;
		} catch (err) {
			clusterDataOffsets.delete(clusterPosition);
			throw err;
		}
	};

	const readAccessUnit = async (cue) => {
		const blockStart = await clusterDataOffset(cue.clusterPosition) + cue.relativePosition;
		const probe = await fetchRange(blockStart, Math.min(blockStart + BLOCK_PROBE_BYTES, header.segmentEnd) - 1);
		const element = readElementHeader(probe, 0);

		// FFmpeg's muxer, which HandBrake uses, keeps a subtitle that has a duration in a
		// BlockGroup, and the Block inside it has the same body as a SimpleBlock.
		let bodyStart = null;
		let bodyEnd = null;
		if (element?.id === ID.SimpleBlock) {
			bodyStart = element.headerLength;
			bodyEnd = element.headerLength + element.size;
		} else if (element?.id === ID.BlockGroup) {
			forEachChild(probe, element.headerLength, element.headerLength + element.size, (child, childBody) => {
				if (child.id !== ID.Block || bodyStart !== null) return;
				bodyStart = childBody;
				bodyEnd = childBody + child.size;
			});
		}
		if (bodyStart === null) throw new Error(`no subtitle block at ${blockStart}`);
		const trackVint = readVint(probe, bodyStart, true);
		if (!trackVint || trackVint.value !== trackNumber) throw new Error(`wrong track at ${blockStart}`);

		// The body is the track number, a signed 16 bit timecode, one flags byte, then the payload.
		const flagsOffset = bodyStart + trackVint.length + 2;
		const dataOffset = flagsOffset + 1;
		if (dataOffset > bodyEnd) throw new Error(`short subtitle block at ${blockStart}`);

		// PGS access units aren't laced, so a laced block is refused rather than read as corrupt subtitle bytes.
		const flags = probe[flagsOffset];
		if (flags === undefined) throw new Error(`short subtitle block header at ${blockStart}`);
		if (flags & 0x06) throw new Error(`laced subtitle block unsupported at ${blockStart}`);

		let bytes;
		if (bodyEnd <= probe.length) {
			bytes = probe.subarray(dataOffset, bodyEnd);
		} else {
			// The probe already holds the start of the payload, so only the tail is fetched.
			const tail = await fetchRange(blockStart + probe.length, blockStart + bodyEnd - 1);
			bytes = concat([probe, tail]).subarray(dataOffset, bodyEnd);
		}
		return {timeMs: cue.time * timestampScale, bytes};
	};

	const compositionOf = (frames) => frames.find(frame => frame[SUP_FRAME_HEADER_BYTES] === 0x16);
	const independent = (frames) => !!(compositionOf(frames)?.[SUP_FRAME_HEADER_BYTES + 3 + 7] & 0xc0);
	const toSupFrames = (unit) => {
		let payload = unit.bytes;
		if (compressionAlgorithm === 0) {
			payload = inflate(payload);
		} else if (compressionAlgorithm === 3 && compressionSettings?.length) {
			payload = concat([compressionSettings, payload]);
		}
		if (!PGS_SEGMENT_TYPES.includes(payload[0])) throw new Error('not a PGS access unit');
		const frames = accessUnitToSup(unit.timeMs, payload);
		const composition = compositionOf(frames);
		if (!composition || composition.length < SUP_FRAME_HEADER_BYTES + 3 + 11 ||
			frames[frames.length - 1]?.[SUP_FRAME_HEADER_BYTES] !== PGS_END_SEGMENT) throw new Error('incomplete PGS display set');
		return frames;
	};

	const loadUnit = (cue) => {
		let pending = unitReads.get(cue);
		if (!pending) {
			pending = readAccessUnit(cue).then(toSupFrames);
			// Prefetch failures are consumed later by readCue, after bounded retries.
			pending.catch(() => {});
			unitReads.set(cue, pending);
		}
		return pending;
	};

	const cueIndexAt = (targetMs) => {
		let left = 0;
		let right = cues.length;
		while (left < right) {
			const middle = Math.floor((left + right) / 2);
			if (cueMs(middle) <= targetMs) left = middle + 1;
			else right = middle;
		}
		return left - 1;
	};

	// Put the cursor on the last cue at or before the target, including its clear composition.
	const arm = (targetMs) => {
		nextCue = Math.max(0, cueIndexAt(targetMs));
		servedFromMs = cues.length ? Math.min(cueMs(nextCue), targetMs) : targetMs;
	};

	const findContext = async () => {
		unitReads.clear();
		// Fetch imminent data while resolving older dependencies, rather than putting
		// a short destination subtitle behind several sequential context requests.
		for (let ahead = 1; ahead <= 2 && nextCue + ahead < cues.length; ahead++) loadUnit(cues[nextCue + ahead]);
		let first = nextCue;
		for (let count = 0; count < MAX_CUES_PER_BATCH && !disposed; count++, first--) {
			const cue = cues[first];
			const frames = await loadUnit(cue).catch(() => null);
			if (!frames || disposed) return false;
			const composition = compositionOf(frames);
			// A blank target followed by an independent acquisition needs no older
			// pixels. Verify that next set before paying for a previous epoch: otherwise
			// the extra round trip can consume the entire first short subtitle.
			if (first === nextCue && composition[SUP_FRAME_HEADER_BYTES + 3 + 7] === 0 &&
				composition[SUP_FRAME_HEADER_BYTES + 3 + 10] === 0 && first + 1 < cues.length) {
				const following = await loadUnit(cues[first + 1]).catch(() => []);
				if (independent(following)) return true;
			}
			// Normal compositions reuse earlier definitions. Keep every display set
			// back to an acquisition/epoch, or to context already held by this decoder.
			if (independent(frames) || first === lastDeliveredCue + 1 && lastDeliveredCue >= 0) {
				nextCue = first;
				servedFromMs = Math.min(servedFromMs, cueMs(first));
				return true;
			}
			if (first === 0) return false;
		}
		return false;
	};

	const prepareContext = async () => {
		if (await findContext()) return true;
		// Missing target or dependency. Reuse the pending lookahead, but never
		// start a new decoder with a delta from the damaged epoch.
		const limit = Math.min(cues.length, nextCue + 1 + MAX_CUES_PER_BATCH);
		let missing = 0;
		for (let i = nextCue + 1; i < limit && !disposed; i++) {
			failedCues.add(i - 1);
			const frames = await loadUnit(cues[i]).catch(() => []);
			// Both prefetched neighbors failing too suggests an unreadable layout
			// or outage. Don't wait through dozens of sequential range timeouts.
			missing = frames.length ? 0 : missing + 1;
			if (missing >= 2) return false;
			if (independent(frames) && !disposed) {
				for (const cue of unitReads.keys()) {
					if (cue.time < cues[i].time) unitReads.delete(cue);
				}
				nextCue = i;
				return true;
			}
		}
		return false;
	};

	const prepare = async () => {
		const cached = indexCache?.value;
		if (cached?.streamUrl === streamUrl && cached.subtitleOrdinal === subtitleOrdinal) {
			({header, trackNumber, timestampScale, cues, compressionAlgorithm, compressionSettings} = cached);
		} else {
			header = parseHeader(await fetchRange(0, HEAD_BYTES - 1));
			if (!header.tracks.length || header.cuesOffset === null) return false;
			const subtitleTracks = header.tracks.filter((entry) => entry.type === SUBTITLE_TRACK_TYPE);
			const track = subtitleTracks[subtitleOrdinal];
			if (!track || track.codec !== PGS_CODEC_ID || track.unsupportedEncoding) return false;
			// zlib and header stripping are both cheap to undo here. bzip2/lzo are rare
			// and deliberately fall back to Jellyfin's extractor instead.
			if (track.compressionAlgorithm !== null && track.compressionAlgorithm !== 0 && track.compressionAlgorithm !== 3) return false;
			trackNumber = track.number;
			compressionAlgorithm = track.compressionAlgorithm;
			compressionSettings = track.compressionSettings;
			timestampScale = header.timestampScale / 1000000;
			cues = await readCues(header.cuesOffset);
			// A cue with no relative position names only the cluster, not where the block sits in it.
			if (!cues.length || cues.some((cue) => cue.relativePosition === null)) return false;
			// The index is immutable; a new decoder only needs a new cursor and target data.
			if (disposed) return false;
			if (indexCache) indexCache.value = {streamUrl, subtitleOrdinal, header, trackNumber, timestampScale, cues, compressionAlgorithm, compressionSettings};
		}
		// Validate the target context before attaching the decoder.
		arm(Math.max(0, startTime || 0) * 1000);
		return prepareContext();
	};

	const readCue = async (cue) => {
		try {
			return await loadUnit(cue);
		} catch {
			// fetchRange already retries. One unavailable cue must not stall the entire batch forever.
			if (!disposed) console.warn('[PgsRenderer] Skipped unavailable in-band subtitle at', cue.time * timestampScale);
			return [];
		} finally {
			unitReads.delete(cue);
		}
	};

	const readBatch = async (targetMs, controller) => {
		const from = nextCue;
		const inWindow = cueIndexAt(targetMs);
		if (from > inWindow && lastDeliveredCue < 0) return null;
		// libpgs peeks a byte into the following block before publishing a display
		// set, and its timestamp lookup also needs a published later composition.
		// Two sets beyond the window satisfy both requirements, including long gaps.
		// Previously delivered lookahead can itself enter the window before
		// the next cue is due. Top it up without reading through a long gap.
		const through = Math.min(cues.length, inWindow + 1 + 2, from + MAX_CUES_PER_BATCH + 2);
		if (through <= from) return null;
		const batch = cues.slice(from, through);
		nextCue = through;
		let delivered = false;
		for (let i = 0; i < batch.length; i += READ_CONCURRENCY) {
			if (disposed) return delivered;
			const group = batch.slice(i, i + READ_CONCURRENCY);
			const reads = group.map(readCue);
			// Preserve timestamp order without holding current data behind future requests.
			for (let j = 0; j < reads.length; j++) {
				const frames = await reads[j];
				if (disposed) return delivered;
				const cueIndex = from + i + j;
				if (frames.length && (!failedCues.has(cueIndex - 1) || independent(frames))) {
					controller.enqueue(concat(frames));
					lastDeliveredCue = cueIndex;
					delivered = true;
				} else {
					failedCues.add(cueIndex);
				}
			}
		}
		return delivered;
	};

	const ready = prepare();
	// A pull that never runs would otherwise leave this rejection unhandled.
	ready.catch(() => {});

	// libpgs pulls from this stream as fast as it parses, so the loop is paced by the
	// playhead: hand over everything up to just past the current position, then wait for
	// the position to move on. Waiting inside the pull is what keeps the whole subtitle
	// track from being read up front, which is the cost this path exists to avoid.
	const pullOnce = async (controller) => {
		if (!(await ready)) {
			controller.close();
			return;
		}
		for (;;) {
			if (disposed) {
				controller.close();
				return;
			}
			const time = getTime();
			const nowMs = (Number.isFinite(time) ? time : 0) * 1000;
			// After a seek forward, everything between the cursor and the playhead is already over.
			if (nextCue + 1 < cues.length && cueMs(nextCue + 1) <= nowMs && cueMs(nextCue) < nowMs - FORWARD_JUMP_MS) {
				arm(nowMs);
				// A damaged target cannot supply decoder context. Skip to the next
				// independent display set without killing libpgs's stream.
				const ok = await prepareContext();
				if (disposed) return controller.close();
				if (!ok) {
					failedCues.add(nextCue++);
					continue;
				}
			}
			const delivered = await readBatch(nowMs + lookaheadSeconds * 1000, controller);
			if (disposed) {
				controller.close();
				return;
			}
			if (delivered) return;
			if (nextCue >= cues.length) {
				controller.close();
				return;
			}
			await delay(POLL_INTERVAL_MS);
		}
	};

	const readable = new ReadableStream({
		pull(controller) {
			return pullOnce(controller);
		},
		cancel: dispose
	});

	return {
		readable,
		ready,
		cueTimestampAt(timeSeconds) {
			const index = cueIndexAt(timeSeconds * 1000);
			return index < 0 ? undefined : Math.round(cueMs(index) * SUP_PTS_UNITS_PER_MS) >>> 0;
		},
		needsRestart(timeSeconds, previousSeconds) {
			const timeMs = timeSeconds * 1000;
			if (timeMs < servedFromMs - RESTART_TOLERANCE_MS) return true;
			// Restart on a large forward seek before the next pull to drop stale reads.
			if (timeMs > previousSeconds * 1000 + FORWARD_JUMP_MS && nextCue < cues.length && cueMs(nextCue) < timeMs - FORWARD_JUMP_MS) return true;
			if (!(timeMs < previousSeconds * 1000 - RESTART_TOLERANCE_MS)) return false;
			// The decoder stream is append-only. A rewind into or before a skipped cue
			// needs a fresh stream even when the surrounding timestamps are buffered.
			for (const index of failedCues) {
				if (index + 1 === cues.length || timeMs < cueMs(index + 1)) return true;
			}
			return false;
		},
		dispose
	};
};
