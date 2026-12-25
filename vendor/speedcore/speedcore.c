/* Shortens one 48 kHz Dolby track by exactly 1.5 without moving its pitch, and
 * encodes it again as the same codec with the same channels and loudness words.
 * All full-range channels share every splice, so the 5.1 image cannot drift apart. */
#include <math.h>
#include <string.h>
#include "libavcodec/avcodec.h"
#include "libavutil/channel_layout.h"
#include "libavutil/opt.h"
#include "libavutil/mem.h"

/* Header words that ffmpeg.patch brings out of the decoder and into the encoder. */
extern int ff_speed_dynrng[6], ff_speed_compr, ff_speed_dialnorm, ff_speed_mix;
extern int ff_speed_enc_dynrng[6], ff_speed_enc_compr, ff_speed_enc_mix;

#define CH 6
#define FRAME 1536
#define CAP 16384            /* input history, a power of two */
#define MASK (CAP - 1)
#define TAIL 2048
#define STAGE 8192
#define NOTES 32             /* header words of the last input frames */
#define LEAD 256             /* silence a Dolby decoder returns first */
#define SPEED 1.5

static AVCodecContext *dec, *enc;
static AVPacket *in, *out;
static AVFrame *pcm, *back;
static int channels;
static double origin;        /* input sample that plays at output zero */
static double rate = SPEED;
static long long have, given;
static float ring[CH][CAP], tail[CH][TAIL], stage[CH][STAGE], win[2][TAIL];
static struct { int dyn[6], compr, dial, mix; } notes[NOTES];
static unsigned char packet[8192] __attribute__((aligned(16)));

/* One splice decision per voice. The main voice is every full-range channel.
 * LFE is a voice of its own: its waves are longer than the main search and a
 * shared cut would chop them. */
static struct voice { int from, to, segment, overlap, reach, dec, first, staged, skip; long long hop; } v[2];

void sc_close(void)
{
    avcodec_free_context(&dec);
    avcodec_free_context(&enc);
    av_packet_free(&in);
    av_packet_free(&out);
    av_frame_free(&pcm);
    av_frame_free(&back);
}

/* start: input samples to pass over, so the output grid falls on the same source
 * times wherever a byte range begins. */
int sc_open(int eac3, int nch, int bitrate, int start)
{
    sc_close();
    av_log_set_level(AV_LOG_QUIET);
    channels = nch;
    dec = avcodec_alloc_context3(avcodec_find_decoder(AV_CODEC_ID_EAC3));
    enc = avcodec_alloc_context3(avcodec_find_encoder(eac3 ? AV_CODEC_ID_EAC3 : AV_CODEC_ID_AC3));
    in = av_packet_alloc(); out = av_packet_alloc();
    pcm = av_frame_alloc(); back = av_frame_alloc();
    if (!dec || !enc || !in || !out || !pcm || !back) return -1;
    /* The words travel with the sound, so the TV applies them as it does at 1x. */
    av_opt_set_double(dec->priv_data, "drc_scale", 0, 0);
    if (avcodec_open2(dec, NULL, NULL) < 0) return -2;
    enc->sample_rate = 48000;
    enc->time_base = (AVRational){ 1, 48000 };
    enc->sample_fmt = AV_SAMPLE_FMT_FLTP;
    enc->bit_rate = bitrate;
    if (channels == 6) enc->ch_layout = (AVChannelLayout)AV_CHANNEL_LAYOUT_5POINT1;
    else av_channel_layout_default(&enc->ch_layout, channels);
    if (avcodec_open2(enc, NULL, NULL) < 0) return -3;
    if (enc->frame_size != FRAME) return -4;
    origin = start;
    have = given = 0;
    ff_speed_dialnorm = -31; ff_speed_compr = ff_speed_mix = -1;
    memset(ff_speed_dynrng, 0, sizeof ff_speed_dynrng);
    memset(ring, 0, sizeof ring);
    memset(notes, 0, sizeof notes);
    for (int i = 0; i < NOTES; i++) { notes[i].compr = notes[i].mix = -1; notes[i].dial = -31; }
    v[0] = (struct voice){ 0, channels, 2048, 720, 720, 4, 1, 0, LEAD, 0 };
    v[1] = (struct voice){ 3, channels == 6 ? 4 : 3, 4096, 1440, 1200, 16, 1, 0, LEAD, 0 };
    for (int k = 0; k < 2; k++) for (int i = 0; i < v[k].overlap; i++)
        win[k][i] = 0.5f - 0.5f * cosf((float)M_PI * (i + 0.5f) / v[k].overlap);
    return FRAME;
}

/* For measuring: 1 encodes again without shortening. */
void sc_rate(double r) { rate = r; }

/* Three signals carry the main choice: centre, fronts, surrounds. */
static inline float mix(int g, int i)
{
    if (g == 3) return ring[3][i];
    if (channels < 3) return ring[0][i] + (channels > 1 ? ring[1][i] : 0);
    return g == 0 ? ring[2][i] : g == 1 ? ring[0][i] + ring[1][i] : ring[4][i] + ring[5][i];
}
static inline float old(int g, int j)
{
    if (g == 3) return tail[3][j];
    if (channels < 3) return tail[0][j] + (channels > 1 ? tail[1][j] : 0);
    return g == 0 ? tail[2][j] : g == 1 ? tail[0][j] + tail[1][j] : tail[4][j] + tail[5][j];
}

/* Where the next segment starts: the place near want that best continues the tail. */
static long long splice(struct voice *s, long long want)
{
    static float cand[3][2048], ref[3][512], keep[3][TAIL], fine[3][TAIL + 128];
    int lfe = s == v + 1, lead = lfe ? 3 : 0, groups = lfe || channels < 3 ? 1 : 3;
    int D = s->dec, n = s->overlap / D, count = 2 * s->reach / D, skip = lfe ? 16 : 2;
    long long lo = want - s->reach, best;
    if (lo < 0) lo = 0;
    best = lo;
    for (int g = 0; g < groups; g++) {
        for (int j = 0; j < s->overlap; j++) keep[g][j] = old(g + lead, j);
        for (int i = 0; i < n; i++) {
            float a = 0;
            for (int k = 0; k < D; k++) a += keep[g][i * D + k];
            ref[g][i] = a;
        }
        for (int i = 0; i < count + n; i++) {
            float a = 0;
            for (int k = 0; k < D; k++) a += mix(g + lead, (lo + i * D + k) & MASK);
            cand[g][i] = a;
        }
    }
    float top = -1e30f;
    for (int at = 0; at <= count; at++) {
        float cross = 0, power = 1e-9f;
        for (int g = 0; g < groups; g++) {
            const float *c = cand[g] + at, *r = ref[g];
            for (int i = 0; i < n; i++) { cross += c[i] * r[i]; power += c[i] * c[i]; }
        }
        /* Prefer the ideal place when nothing separates the candidates. */
        float far = (float)(at * D + lo - want) / s->reach;
        float score = cross / sqrtf(power);
        score -= 0.1f * far * far * fabsf(score);
        if (score > top) { top = score; best = lo + at * D; }
    }
    lo = best - D + 1; if (lo < 0) lo = 0;
    top = -1e30f;
    for (int g = 0; g < groups; g++)
        for (int i = 0; i < s->overlap + 2 * D; i++) fine[g][i] = mix(g + lead, (lo + i) & MASK);
    for (int at = 0; at < 2 * D - 1; at++) {
        float cross = 0, power = 1e-9f;
        for (int g = 0; g < groups; g++)
            for (int i = 0; i < s->overlap; i += skip) {
                float r = keep[g][i], c = fine[g][at + i];
                cross += c * r; power += c * c;
            }
        float score = cross / sqrtf(power);
        if (score > top) { top = score; best = lo + at; }
    }
    return best;
}

/* Append one spliced segment to the stage when enough input is here. */
static int stretch(struct voice *s, int final)
{
    int step = s->segment - s->overlap;
    /* A segment runs at 1x, so centre its drift on the ideal line. */
    long long want = llround(s->hop * step * rate + origin + (s->hop ? 0.5 * (rate - 1) * s->segment : 0));
    if (!final && want + s->reach + s->segment + 2 * s->dec > have) return 0;
    if (s->staged + step > STAGE) return 0;
    long long at = s->first ? want : splice(s, want);
    for (int c = s->from; c < s->to; c++) {
        if (s == v && c == 3 && channels == 6) continue;
        float *o = stage[c] + s->staged;
        for (int i = 0; i < step; i++) {
            float x = at + i < have ? ring[c][(at + i) & MASK] : 0;
            if (s->first || i >= s->overlap) o[i] = x;
            else { float w = win[s - v][i]; o[i] = x * w + tail[c][i] * (1 - w); }
        }
        for (int i = 0; i < s->overlap; i++) tail[c][i] = at + step + i < have ? ring[c][(at + step + i) & MASK] : 0;
    }
    s->first = 0;
    s->hop++;
    s->staged += step;
    if (s->skip) {
        int n = s->skip < s->staged ? s->skip : s->staged;
        for (int c = s->from; c < s->to; c++) {
            if (s == v && c == 3 && channels == 6) continue;
            memmove(stage[c], stage[c] + n, (s->staged - n) * sizeof(float));
        }
        s->staged -= n; s->skip -= n;
    }
    return 1;
}

static int encode(void)
{
    back->nb_samples = FRAME;
    back->format = enc->sample_fmt;
    back->sample_rate = 48000;
    av_channel_layout_copy(&back->ch_layout, &enc->ch_layout);
    if (!back->buf[0] && av_frame_get_buffer(back, 0) < 0) return -1;
    if (av_frame_make_writable(back) < 0) return -1;
    for (int c = 0; c < channels; c++) {
        memcpy(back->extended_data[c], stage[c], FRAME * sizeof(float));
        struct voice *s = channels == 6 && c == 3 ? v + 1 : v;
        memmove(stage[c], stage[c] + FRAME, (s->staged - FRAME) * sizeof(float));
    }
    v[0].staged -= FRAME;
    if (channels == 6) v[1].staged -= FRAME;
    back->pts = given * FRAME;
    /* Take each block's words from the source block it was cut from. */
    for (int b = 0; b < 6; b++) {
        long long src = llround((given * FRAME + b * 256) * rate + origin) / 256;
        int n = (src / 6) % NOTES;
        ff_speed_enc_dynrng[b] = notes[n].dyn[src % 6];
        if (b) continue;
        ff_speed_enc_compr = notes[n].compr;
        ff_speed_enc_mix = notes[n].mix;
        av_opt_set_int(enc->priv_data, "dialnorm", notes[n].dial ? notes[n].dial : -31, 0);
    }
    given++;
    return avcodec_send_frame(enc, back);
}

/* AC-3 keeps its downmix levels in the first bits after acmod: centre, surround,
 * and Dolby Surround for stereo. Bit 6 marks them as present. */
static int ac3_mix(const unsigned char *d)
{
    int bits = d[6] << 8 | d[7], mode = bits >> 13, at = 13, c = 1, s = 1, ds = 0;
    if ((mode & 1) && mode != 1) c = bits >> (at -= 2) & 3;
    if (mode & 4) s = bits >> (at -= 2) & 3;
    if (mode == 2) ds = bits >> (at -= 2) & 3;
    return 64 | c << 4 | s << 2 | ds;
}

/* Takes one block's payload and returns the samples in it. */
int sc_write(const unsigned char *data, int size)
{
    static const enum AVChannel place[6][2] = {
        { AV_CHAN_FRONT_LEFT, AV_CHAN_NONE }, { AV_CHAN_FRONT_RIGHT, AV_CHAN_NONE }, { AV_CHAN_FRONT_CENTER, AV_CHAN_NONE },
        { AV_CHAN_LOW_FREQUENCY, AV_CHAN_NONE }, { AV_CHAN_SIDE_LEFT, AV_CHAN_BACK_LEFT },
        { AV_CHAN_SIDE_RIGHT, AV_CHAN_BACK_RIGHT } };
    int got = 0;
    while (size > 7) {
        int len, blocks = 6, plus = data[5] >> 3 > 10;
        if (data[0] != 11 || data[1] != 119) return -10;
        if (data[4] >> 6) return -11;                       /* not 48 kHz */
        if (plus) {
            static const int count[] = { 1, 2, 3, 6 };
            len = 2 * (((data[2] & 7) << 8 | data[3]) + 1);
            blocks = count[(data[4] >> 4) & 3];
        } else {
            static const int rates[] = { 32,40,48,56,64,80,96,112,128,160,192,224,256,320,384,448,512,576,640 };
            int code = data[4] & 63;
            if (code > 37) return -12;
            len = rates[code >> 1] * 4;
        }
        if (len > size) return -13;
        /* Leave out dependent substreams; they only widen a complete 5.1. */
        if (plus && data[2] >> 6 == 1) { data += len; size -= len; continue; }
        if (av_new_packet(in, len) < 0) return -14;
        memcpy(in->data, data, len);
        if (plus) ff_speed_mix = -1;
        int bad = avcodec_send_packet(dec, in), n = blocks * 256;
        av_packet_unref(in);
        if (!bad) bad = avcodec_receive_frame(dec, pcm);
        if (!bad && (pcm->nb_samples != n || pcm->sample_rate != 48000)) return -15;
        const float *src[6] = { 0 };
        if (!bad) for (int c = 0; c < 6; c++) for (int k = 0; k < 2 && !src[c]; k++) {
            int x = av_channel_layout_index_from_channel(&pcm->ch_layout, place[c][k]);
            if (x >= 0) src[c] = (const float *)pcm->extended_data[x];
        }
        if (channels == 1 && src[2]) src[0] = src[2];
        /* A damaged frame becomes silence of the same length. */
        for (int c = 0; c < channels; c++) for (int i = 0; i < n; i++)
            ring[c][(have + i) & MASK] = src[c] ? src[c][i] : 0;
        int blk = (int)(have / 256 % 6), note = (int)(have / FRAME % NOTES);
        for (int b = 0; b < blocks && blk + b < 6; b++) notes[note].dyn[blk + b] = ff_speed_dynrng[b];
        notes[note].compr = ff_speed_compr; notes[note].dial = ff_speed_dialnorm;
        notes[note].mix = plus ? ff_speed_mix : ac3_mix(data);
        if (!bad) av_frame_unref(pcm);
        have += n;
        got += n;
        data += len; size -= len;
    }
    return got;
}

/* Returns the next packet's length, 0 when more input is needed. */
int sc_read(int final)
{
    for (;;) {
        int r = avcodec_receive_packet(enc, out);
        if (!r) {
            int n = out->size;
            if (n > (int)sizeof packet) return -20;
            memcpy(packet, out->data, n);
            av_packet_unref(out);
            return n;
        }
        if (r != AVERROR(EAGAIN)) return -21;
        int two = channels == 6;
        if (v[0].staged >= FRAME && (!two || v[1].staged >= FRAME)) {
            if (encode() < 0) return -22;
            continue;
        }
        if (v[0].staged < FRAME && stretch(v, final)) continue;
        if (two && v[1].staged < FRAME && stretch(v + 1, final)) continue;
        return final ? -23 : 0;
    }
}

/* A hole in the source track. */
void sc_silence(int n)
{
    for (int c = 0; c < channels; c++) for (int i = 0; i < n; i++) ring[c][(have + i) & MASK] = 0;
    have += n;
}
const unsigned char *sc_packet(void) { return packet; }
