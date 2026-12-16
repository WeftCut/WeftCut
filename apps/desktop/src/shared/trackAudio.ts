interface AudioTrack {
  enabled: boolean
  muted: boolean
  solo: boolean
  layers: readonly { params: { kind: string } }[]
}

export function carriesAudio(track: AudioTrack): boolean {
  return track.layers.some(l => l.params.kind === 'Audio' || l.params.kind === 'CompositionRef')
}

// A track may lose its last audio clip or be disabled while soloed. Its
// dormant flag must not silence its siblings. Twin of audio_tracks in mix.rs.
export function activeTrackSolo(track: AudioTrack): boolean {
  return track.enabled && track.solo && carriesAudio(track)
}

export function trackAudioEnabled(track: AudioTrack, anySolo: boolean): boolean {
  return track.enabled && !track.muted && (!anySolo || track.solo)
}
