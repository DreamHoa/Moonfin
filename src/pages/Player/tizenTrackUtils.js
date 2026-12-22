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
const plainTextTrack = (track) => {
	try {
		const info = typeof track.extra_info === 'string' ? JSON.parse(track.extra_info) : track.extra_info;
		return info?.fourCC?.toLowerCase() === 'text/plain';
	} catch {
		return false;
	}
};

export const mapJellyfinTrackToTizen = (avplayTracks, jellyfinStreams, type, jellyfinIndex) => {
	const tracks = (Array.isArray(avplayTracks) ? avplayTracks : []).filter((t) => t.type === type);
	if (tracks.length === 0) return null;

	let streams = Array.isArray(jellyfinStreams) ? jellyfinStreams : [];
	// Extraction over the API doesn't remove a track from the original file.
	// Only sidecars sit outside AVPlay's physical subtitle order.
	if (type === 'TEXT') streams = streams.filter((s) => !s.isExternal);
	if (type === 'TEXT' && tracks.length === TIZEN_TEXT_TRACK_LIMIT) streams = streams.slice(0, TIZEN_TEXT_TRACK_LIMIT);
	if (streams.length !== tracks.length) {
		const hidden = type === 'AUDIO' ? HIDDEN_AUDIO_CODECS : HIDDEN_TEXT_CODECS;
		const isHidden = (s) => hidden.includes((s.codec || '').toLowerCase());
		// AVPlay does decode some of these once the experimental codecs are on, and there
		// dropping the target resolved a TrueHD pick to nothing. Keeping it only holds while
		// the lists line up, since a short list pairs it with the wrong track.
		const withTarget = streams.filter((s) => s.index === jellyfinIndex || !isHidden(s));
		streams = withTarget.length === tracks.length
			? withTarget
			: withTarget.filter((s) => !isHidden(s));
	}
	if (type === 'TEXT' && streams.length > tracks.length && tracks.every(plainTextTrack)) {
		const plain = streams.filter((s) => !['ass', 'ssa'].includes((s.codec || '').toLowerCase()));
		if (plain.length === tracks.length && plain.every((s) => ['srt', 'subrip'].includes((s.codec || '').toLowerCase()))) {
			streams = plain;
		}
	}
	// With an unexplained omission, let the app render the requested track.
	if (type === 'TEXT' && streams.length !== tracks.length) return null;

	const pos = streams.findIndex((s) => s.index === jellyfinIndex);
	if (pos < 0 || pos >= tracks.length) return null;
	return tracks[pos].index;
};
