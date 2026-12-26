export const playbackRates = [1, 1.25, 1.5, 2]

// Samsung's 2022 UHD entry models cap H.264 above Full HD at 30 fps.
export function sourceFpsLimit(info, rate) {
  const video = info?.mediaSource?.MediaStreams?.find(s => s.Type === 'Video')
  const uhdAvc = /^(h\.?264|avc1?)$/i.test(video?.Codec) && (video.Width > 1920 || video.Height > 1080)
  return (uhdAvc ? 30 : 60) / rate
}

// At 1.25x, six AAC frames must fit in five Dolby frames. Single-frame MKV
// blocks need room for two AAC packets at once. Keep unknown bitrates eligible.
export function speedBitrateWarning(info, index, rate) {
  if (rate !== 1.25) return ''
  const track = info?.mediaSource?.MediaStreams?.find(s => s.Type === 'Audio' && !s.IsExternal && s.Index === index)
  const bits = Number(track?.BitRate)
  return bits > 0 && bits < 192000 ? '1.25× 需要音轨码率至少 192 kbps' : ''
}

// Emby indices include video and subtitles. Map the chosen audio by its
// ordinal among internal audio streams, then verify the MKV track in the relay.
export function speedChoice(info, index, rate) {
  if (rate === 1 || !playbackRates.includes(rate)) return null
  const source = info?.mediaSource
  if (info?.playMethod !== 'DirectPlay' || !/^mkv$/i.test(source?.Container) ||
      source.LiveStreamId || !(source.Size > 0)) return null
  const streams = source.MediaStreams || []
  const video = streams.find(s => s.Type === 'Video')
  if (!video || Number(video.RealFrameRate || video.AverageFrameRate || 0) > sourceFpsLimit(info,rate)) return null
  const audio = streams.filter(s => s.Type === 'Audio' && !s.IsExternal)
  const ordinal = audio.findIndex(s => s.Index === index)
  const track = audio[ordinal]
  const codec = String(track?.Codec || '').toLowerCase().replace(/[^a-z0-9]/g,'')
  if (!['ac3','eac3'].includes(codec) || (track.SampleRate && Number(track.SampleRate) !== 48000)) return null
  if (speedBitrateWarning(info, index, rate)) return null
  return { ordinal, count: audio.length, codec, rate }
}
