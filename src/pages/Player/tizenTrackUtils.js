import {DTS_FAMILY_CODECS} from '../../platform/tizen/video.js';
import {PGS_SUBTITLE_CODECS, BURN_IN_SUBTITLE_CODECS} from '../../utils/subtitleCodecs.js';

// AVPlay leaves tracks it can't decode out of getTotalTrackInfo, so pairing by
// position against the full Jellyfin list drifts whenever one sits before the
// target. When the counts disagree, the codecs AVPlay hides are dropped first.
const HIDDEN_AUDIO_CODECS = [...DTS_FAMILY_CODECS, 'truehd', 'mlp'];
const HIDDEN_TEXT_CODECS = [...PGS_SUBTITLE_CODECS, ...BURN_IN_SUBTITLE_CODECS, 'vobsub'];
const TIZEN_TEXT_TRACK_LIMIT = 30;

// On the BU8000 a file with ASS, SubRip, ASS exposed just one text/plain
// track. Don't assume this of firmware that omits the codec or exposes ASS.
const textFormat = (track) => {
	try {
		const info = typeof track.extra_info === 'string' ? JSON.parse(track.extra_info) : track.extra_info;
		const name = info?.fourCC?.toLowerCase();
		if (!name) return null;
		if (name === 'text/plain') return 'plain';
		if (PGS_SUBTITLE_CODECS.includes(name) || /(?:^|[\/_-])pgs$/.test(name)) return 'pgs';
		if (/(?:^|[\/_-])(ass|ssa)$/.test(name)) return 'ass';
		return 'other';
	} catch {
		return null;
	}
};

const codecOf = (s) => (s.codec || '').toLowerCase();
const isHiddenText = (s) => HIDDEN_TEXT_CODECS.includes(codecOf(s));
const isSrt = (s) => ['srt', 'subrip'].includes(codecOf(s));
const isAss = (s) => ['ass', 'ssa'].includes(codecOf(s));

// AVPlay's TEXT list says nothing about what it left out, so every reading of the file that explains
// the list is tried: all tracks there, without the bitmap ones, and without ASS. Even unnamed
// bitmap tracks can take the place of hidden ASS. A bitmap is never plain text
// and SRT always is. Readings that disagree about the target leave it to the app to draw.
const mapText = (tracks, embedded, target) => {
	const formats = tracks.map(textFormat);
	const named = formats.includes('plain');
	const allPlain = formats.every(format => format === 'plain');
	const shown = embedded.filter((s) => !isHiddenText(s));
	const readings = [embedded, embedded.filter((s) => s.index === target || !isHiddenText(s)), shown];
	if (named || embedded.some(isHiddenText)) {
		readings.push(embedded.filter((s) => !isAss(s)));
		// Without both, only SRT is known to show up as plain text.
		const rest = shown.filter((s) => !isAss(s));
		if (allPlain && rest.every(isSrt)) readings.push(rest);
	}
	const fits = (s, i) => {
		const format = formats[i];
		if (format === 'pgs') return PGS_SUBTITLE_CODECS.includes(codecOf(s));
		if (format === 'ass') return isAss(s);
		if (format === 'plain') return !isHiddenText(s);
		return !named || !format || !isSrt(s);
	};
	const answers = new Set();
	for (const reading of readings) {
		// AVPlay lists no more than its limit, so a full list may only be the start.
		const list = tracks.length === TIZEN_TEXT_TRACK_LIMIT ? reading.slice(0, TIZEN_TEXT_TRACK_LIMIT) : reading;
		if (list.length === tracks.length && list.every(fits)) answers.add(list.findIndex((s) => s.index === target));
	}
	const [pos] = answers;
	return answers.size === 1 && pos >= 0 ? tracks[pos].index : null;
};

export const mapJellyfinTrackToTizen = (avplayTracks, jellyfinStreams, type, jellyfinIndex) => {
	const tracks = (Array.isArray(avplayTracks) ? avplayTracks : []).filter((t) => t.type === type);
	if (tracks.length === 0) return null;

	let streams = Array.isArray(jellyfinStreams) ? jellyfinStreams : [];
	// Extraction over the API doesn't remove a track from the original file.
	// Only sidecars sit outside AVPlay's physical subtitle order.
	if (type === 'TEXT') return mapText(tracks, streams.filter((s) => !s.isExternal), jellyfinIndex);
	if (streams.length !== tracks.length) {
		const isHidden = (s) => HIDDEN_AUDIO_CODECS.includes(codecOf(s));
		// AVPlay does decode some of these once the experimental codecs are on, and there
		// dropping the target resolved a TrueHD pick to nothing. Keeping it only holds while
		// the lists line up, since a short list pairs it with the wrong track.
		const withTarget = streams.filter((s) => s.index === jellyfinIndex || !isHidden(s));
		streams = withTarget.length === tracks.length
			? withTarget
			: withTarget.filter((s) => !isHidden(s));
	}

	const pos = streams.findIndex((s) => s.index === jellyfinIndex);
	if (pos < 0 || pos >= tracks.length) return null;
	return tracks[pos].index;
};
