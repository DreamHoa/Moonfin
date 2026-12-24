// Emby indices include video and subtitles. Map the chosen audio by its
// ordinal among internal audio streams, then verify the MKV track in the relay.
export function speedChoice(info, index) {
  const source = info?.mediaSource
  if (info?.playMethod !== 'DirectPlay' || !/^mkv$/i.test(source?.Container) ||
      source.LiveStreamId || !(source.Size > 0)) return null
  const streams = source.MediaStreams || []
  const video = streams.find(s => s.Type === 'Video')
  if (!video || Number(video.RealFrameRate || video.AverageFrameRate || 0) > 40) return null
  const audio = streams.filter(s => s.Type === 'Audio' && !s.IsExternal)
  const ordinal = audio.findIndex(s => s.Index === index)
  const track = audio[ordinal]
  const codec = String(track?.Codec || '').toLowerCase().replace(/[^a-z0-9]/g,'')
  if (!['ac3','eac3'].includes(codec) || (track.SampleRate && Number(track.SampleRate) !== 48000)) return null
  return { ordinal, count: audio.length, codec }
}
