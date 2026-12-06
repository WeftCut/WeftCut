// Which linked Audio layer a VideoClip plays its sound through, read by the
// actor (main/state/mutations/links.ts `linkedAudioPartner`: pause detection
// and linked audio transitions) and the timeline's cut gate
// (renderer/timeline/transitions.ts), so both find the same sound.

/** The Audio layer a VideoClip of media `media` plays its sound through, among
 *  the Audio members of its link: the one that shares its media, else the sole
 *  one, else none. Same media before sole member, because a paired import is
 *  the common case and a second Audio member (music, a voiceover) must not win
 *  over the clip's own sound; two Audio members and neither shares the media
 *  is ambiguous, so there is no partner rather than a guess. */
export function soundPartner<A>(media: string, linkedAudio: readonly A[], mediaOf: (audio: A) => string): A | null {
  return linkedAudio.find((a) => mediaOf(a) === media) ?? (linkedAudio.length === 1 ? linkedAudio[0] : null)
}
