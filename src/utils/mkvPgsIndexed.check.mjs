// Synthetic Matroska fixtures adapted from the BU8000 fork's indexed PGS checks.
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {createInBandPgsSource} from './mkvPgsSource.js';
import {indexedPgsRenderer} from '../pages/Player/indexedPgsRenderer.js';

const ascii = (text) => new Uint8Array([...text].map((c) => c.charCodeAt(0)));

const encodeId = (id) => {
	const bytes = [];
	let value = id;
	do {
		bytes.unshift(value & 0xff);
		value = Math.floor(value / 256);
	} while (value > 0);
	return new Uint8Array(bytes);
};

const uintBytes = (value, length) => {
	const out = new Uint8Array(length);
	let remaining = value;
	for (let i = length - 1; i >= 0; i--) {
		out[i] = remaining & 0xff;
		remaining = Math.floor(remaining / 256);
	}
	return out;
};

// Each byte of a VINT carries seven bits of value, and all ones is reserved for an unknown size.
const encodeSize = (size) => {
	let length = 1;
	while (size >= 2 ** (7 * length) - 1) length++;
	const bytes = uintBytes(size, length);
	bytes[0] |= 0x80 >> (length - 1);
	return bytes;
};

const element = (id, body) => {
	const idBytes = encodeId(id);
	const sizeBytes = encodeSize(body.length);
	const out = new Uint8Array(idBytes.length + sizeBytes.length + body.length);
	out.set(idBytes, 0);
	out.set(sizeBytes, idBytes.length);
	out.set(body, idBytes.length + sizeBytes.length);
	return out;
};

const join = (parts) => {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
};

const pgsSegment = (type, payload) => join([new Uint8Array([type]), uintBytes(payload.length, 2), payload]);

const displaySet = (marker, objectBytes = 0, state = 0x80, objectCount = 1) => join([
	pgsSegment(0x16, new Uint8Array([0x07, 0x80, 0x04, 0x38, 0, 0, marker, state, 0, 0, objectCount, ...new Array(objectCount * 8).fill(0)])),
	pgsSegment(0x14, new Uint8Array([0x00, marker])),
	...(objectBytes > 0 ? [pgsSegment(0x15, new Uint8Array(objectBytes).fill(marker))] : []),
	pgsSegment(0x80, new Uint8Array([]))
]);

// The track number in a block is a variable length integer, marker bit and all.
const simpleBlock = (trackNumber, payload) => join([
	encodeSize(trackNumber),
	new Uint8Array([0x00, 0x00, 0x80]),
	payload
]);

const trackEntry = (number, type, codec, extra = []) => element(0xae, join([
	element(0xd7, uintBytes(number, 1)),
	element(0x83, uintBytes(type, 1)),
	element(0x86, ascii(codec)),
	...extra
]));

const contentEncodings = (fields) => element(0x6d80, element(0x6240, join(fields)));

// mkvmerge's default for PGS: every block zlib compressed, declared once on the track.
const ZLIB = contentEncodings([element(0x5034, element(0x4254, uintBytes(0, 1)))]);

/**
 * Build a real Matroska file with a subtitle cue per cluster, so the source sees the same
 * layout it sees in the wild: cues at the end, subtitle blocks buried behind filler.
 */
const buildFile = ({subtitleTimes, fillerBytes = 200 * 1024, subtitlePayloadBytes = 0, blockGroup = false, omitRelativePosition = false, brokenIndex = -1, zlib = false, incompleteSets = false, compositionStates = [], compositionObjectCounts = []}) => {
	const tracks = element(0x1654ae6b, join([
		trackEntry(1, 1, 'V_MPEGH/ISO/HEVC'),
		trackEntry(2, 17, 'S_HDMV/PGS', zlib ? [ZLIB] : [])
	]));
	const info = element(0x1549a966, element(0x2ad7b1, uintBytes(1000000, 3)));

	const seekHeadFor = (cuesPosition) => element(0x114d9b74, element(0x4dbb, join([
		element(0x53ab, encodeId(0x1c53bb6b)),
		element(0x53ac, uintBytes(cuesPosition, 4))
	])));
	// Cluster and cue positions are measured from the first byte of the segment, which
	// is where the seek head starts, not where the clusters do.
	let segmentRelative = seekHeadFor(0).length + info.length + tracks.length;
	const clusters = [];
	const cuePoints = [];
	for (const [index, time] of subtitleTimes.entries()) {
		const filler = new Uint8Array(fillerBytes).fill(0x55);
		let subtitle = displaySet(time & 0xff, subtitlePayloadBytes, compositionStates[index], compositionObjectCounts[index]);
		// The spec's one segment per block, where the rest of the display set sits in blocks with no cue.
		if (incompleteSets) subtitle = pgsSegment(0x16, new Uint8Array([0x00, time & 0xff]));
		if (zlib) subtitle = new Uint8Array(deflateSync(subtitle));
		// FFmpeg writes a BlockGroup with the duration ahead of the Block, and a Void stands in for a broken one.
		let block = blockGroup
			? element(0xa0, join([element(0x9b, uintBytes(500, 2)), element(0xa1, simpleBlock(2, subtitle))]))
			: element(0xa3, simpleBlock(2, subtitle));
		if (index === brokenIndex) block = element(0xec, simpleBlock(2, subtitle));
		const timecode = element(0xe7, uintBytes(time, 4));
		const video = element(0xa3, simpleBlock(1, filler));
		const clusterBody = element(0x1f43b675, join([timecode, video, block]));
		// CueRelativePosition counts from the first byte after the cluster header.
		const blockOffset = timecode.length + video.length;
		clusters.push(clusterBody);
		cuePoints.push(element(0xbb, join([
			element(0xb3, uintBytes(time, 4)),
			element(0xb7, join([
				element(0xf7, uintBytes(2, 1)),
				element(0xf1, uintBytes(segmentRelative, 4)),
				...(omitRelativePosition ? [] : [element(0xf0, uintBytes(blockOffset, 4))])
			]))
		])));
		segmentRelative += clusterBody.length;
	}
	const cues = element(0x1c53bb6b, join(cuePoints));
	return join([
		element(0x1a45dfa3, new Uint8Array([0x42, 0x86, 0x81, 0x01])),
		element(0x18538067, join([seekHeadFor(segmentRelative), info, tracks, ...clusters, cues]))
	]);
};

const openSource = (options = {}) => createInBandPgsSource({streamUrl: 'http://server/stream', subtitleOrdinal: 0, getTime: () => 0, ...options});

const readAll = async (source) => {
	const reader = source.readable.getReader();
	const chunks = [];
	for (let i = 0; i < 100; i++) {
		const {value, done} = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	return join(chunks);
};

const ptsOf = (bytes) => {
	const times = [];
	for (let offset = 0; offset + 13 <= bytes.length;) {
		const length = (bytes[offset + 11] << 8) | bytes[offset + 12];
		times.push((bytes[offset + 2] << 24) | (bytes[offset + 3] << 16) | (bytes[offset + 4] << 8) | bytes[offset + 5]);
		offset += 10 + 3 + length;
	}
	return times;
};


const original = globalThis.fetch;
let requests = [];
let bytes;
let block;
globalThis.fetch = async (_, {headers, signal}) => {
	const [, start, end] = /bytes=(\d+)-(\d+)/.exec(headers.Range).map(Number);
	requests.push(start);
	// As on the TV: a range past the end of the file loses its body.
	if (start && end >= bytes.length) return {status: 206, arrayBuffer: async () => { throw new TypeError('Failed to fetch'); }};
	if (start === block) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
	return {status: 206, arrayBuffer: async () => bytes.slice(start, end + 1).buffer};
};
const times = async (source) => [...new Set(ptsOf(await readAll(source)).map((t) => t / 90))];
try {
	const indexCache = {};
	bytes = buildFile({subtitleTimes: [1000, 2000, 3000, 4000, 5000], compositionStates: [128, 128, 0, 0, 128], blockGroup: true, zlib: true});
	let source = openSource({startTime: 4, indexCache});
	assert.equal(await source.ready, true);
	assert.equal(source.cueTimestampAt(0.5), undefined);
	assert.equal(source.cueTimestampAt(4.3), 360000);
	assert.deepEqual(await times(source), [2000, 3000, 4000, 5000]);
	assert.ok(source.needsRestart(0, 4));
	source.dispose();
	requests = [];
	source = openSource({startTime: 1, indexCache});
	assert.equal(await source.ready, true);
	assert.deepEqual(await times(source), [1000, 2000, 3000, 4000, 5000]);
	assert.ok(!requests.includes(0) && requests.length > 0);
	source.dispose();
	source = openSource({subtitleOrdinal: 1, indexCache});
	assert.equal(await source.ready, false);
	assert.ok(requests.includes(0));
	source.dispose();

	// No acquisition point: use a sidecar instead of putting up pixels from a different epoch.
	bytes = buildFile({subtitleTimes: [1000, 2000], compositionStates: [0, 0]});
	source = openSource({startTime: 2});
	assert.equal(await source.ready, false);
	source.dispose();

	// Corrupt middle block: continue drawing, retry the skipped one only on a rewind across it.
	bytes = buildFile({subtitleTimes: [1000, 2000, 5000, 8000], brokenIndex: 1});
	source = openSource();
	assert.equal(await source.ready, true);
	assert.deepEqual(await times(source), [1000, 5000, 8000]);
	assert.ok(source.needsRestart(2.5, 8));
	assert.ok(!source.needsRestart(5, 8));
	assert.ok(!source.needsRestart(2.5, 2));
	source.dispose();

	// Opening or rewinding on a bad set must not feed the decoder its dependent updates.
	for (const startTime of [2, 3]) {
		bytes = buildFile({subtitleTimes: [1000, 2000, 3000, 4000, 5000], brokenIndex: 1, compositionStates: [128, 128, 0, 64, 0]});
		source = openSource({startTime});
		assert.equal(await source.ready, true);
		assert.deepEqual(await times(source), [4000, 5000]);
		assert.ok(source.needsRestart(2, 5));
		source.dispose();
	}
	bytes = buildFile({subtitleTimes: [1000, 2000, 3000], brokenIndex: 0, compositionStates: [128, 0, 128]});
	source = openSource();
	assert.equal(await source.ready, true);
	assert.deepEqual(await times(source), [3000]);
	source.dispose();

	// A file that never supplies complete display sets still falls back promptly.
	requests = [];
	bytes = buildFile({subtitleTimes: [1000, 2000, 3000, 4000, 5000], incompleteSets: true});
	source = openSource();
	assert.equal(await source.ready, false);
	assert.ok(requests.length <= 8, 'header, index and at most three cluster/block pairs');
	source.dispose();

	bytes = buildFile({subtitleTimes: [1000, 2000, 3000, 4000], brokenIndex: 1, compositionStates: [128, 128, 0, 64]});
	source = openSource();
	assert.deepEqual(await times(source), [1000, 4000]);
	source.dispose();

	// Once a prefetched set enters the window, libpgs still needs two sets past it.
	bytes = buildFile({subtitleTimes: [1000, 20000, 60000, 80000, 100000]});
	let now = 0;
	source = openSource({getTime: () => now});
	const progressive = source.readable.getReader();
	for (const time of [1000, 20000, 60000]) assert.equal(ptsOf((await progressive.read()).value)[0], time * 90);
	now = 5;
	const timeout = setTimeout(() => source.dispose(), 1500);
	const extra = await progressive.read();
	clearTimeout(timeout);
	assert.equal(extra.done, false);
	assert.equal(ptsOf(extra.value)[0], 80000 * 90);
	await progressive.cancel();

	// A future request may hang. Deliver the current set and cancel outstanding work on stop.
	bytes = buildFile({subtitleTimes: [1000, 2000, 3000]});
	const cache = {};
	source = openSource({indexCache: cache});
	assert.equal(await source.ready, true);
	await times(source);
	source.dispose();
	block = cache.value.header.segmentDataOffset + cache.value.cues[1].clusterPosition;
	source = openSource({indexCache: cache});
	assert.equal(await source.ready, true);
	const reader = source.readable.getReader();
	assert.equal(ptsOf((await reader.read()).value)[0], 90000);
	await reader.cancel();
	source.dispose();
} finally {
	globalThis.fetch = original;
}

const renders = [], cached = [], draws = [];
const pgs = {displaySets: [{}], updateTimestamps: [90000], cacheSubtitleAtIndex(i) { cached.push(i); }};
const impl = {
	pgs, previousTimestampIndex: 0, renderer: {draw(data) { draws.push(data); }},
	renderAtIndex(i) {
		if (this.previousTimestampIndex === i) return;
		this.previousTimestampIndex = i;
		renders.push(i);
		pgs.cacheSubtitleAtIndex(i + 1);
	}
};
const renderer = indexedPgsRenderer({implementation: impl, dispose() {}}, {
	cueTimestampAt: (t) => t * 90000, needsRestart: (t, old) => t < old, dispose() {}
}, 1);
renderer.renderAtTimestamp(1);
assert.deepEqual(renders, [0]);
assert.deepEqual(cached, []);
renderer.renderAtTimestamp(2);
pgs.displaySets.push({});
pgs.updateTimestamps.push(180000);
renderer.renderAtTimestamp(2);
assert.deepEqual(renders, [0, -1, 1]);
assert.ok(renderer.needsRestart(1));
impl.renderer.draw(1);
renderer.dispose();
impl.renderer.draw(2);
assert.deepEqual(draws, [1]);
console.log('mkvPgsIndexed ok');
