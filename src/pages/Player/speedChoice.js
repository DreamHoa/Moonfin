export const playbackRates = [1, 1.25, 1.5, 2]

// Samsung's 2022 UHD entry models cap H.264 above Full HD at 30 fps.
export function sourceFpsLimit(info, rate) {
  const video = info?.mediaSource?.MediaStreams?.find(s => s.Type === 'Video')
  const uhdAvc = /^(h\.?264|avc1?)$/i.test(video?.Codec) && (video.Width > 1920 || video.Height > 1080)
  return (uhdAvc ? 30 : 60) / rate
}

// Keep the conservative 1.25x limit for this trial. The worker also checks
// actual packet capacity and layout when Emby lacks reliable metadata.
export function speedBitrateWarning(info, index, rate) {
  if (rate === 1) return ''
  const track = info?.mediaSource?.MediaStreams?.find(s => s.Type === 'Audio' && !s.IsExternal && s.Index === index)
  const bits = Number(track?.BitRate)
  const channels = Number(track?.Channels)
  if (channels > 0 && ![1, 2, 6, 8].includes(channels)) return '此声道布局暂不支持倍速'
  if (rate === 1.25 && bits > 0 && bits < 192000) return '1.25× 需要音轨码率至少 192 kbps'
  if (bits > 0 && bits < 96000) return '倍速需要音轨码率至少 96 kbps'
  if (bits > 1024000) return '此高码率音轨暂不支持倍速'
  return ''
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
