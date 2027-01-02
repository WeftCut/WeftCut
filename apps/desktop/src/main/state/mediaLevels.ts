import { captureImportSession, type MediaImportDeps } from './mediaImport'
import type { MediaItem } from './model'
import { lacksLevel } from './mutations/media'

/** Record the declared level of every video imported before levels were
 * probed (docs/data-model.md § MediaItem). Each such file is probed once,
 * one after another, and the levels land in a single write, so a project
 * pays for this on one open. An item whose probe fails keeps no level and is
 * read again by the next open. */
export async function fillMediaLevels(
  deps: Pick<MediaImportDeps, 'actor' | 'workspaceDir' | 'importGeneration' | 'compute'>,
  report: (mediaId: string, error: unknown) => void,
  /** Whether the item's file still holds its bytes: a level read from other
   *  bytes is not this item's (ADR 0153). */
  holds: (item: MediaItem) => Promise<boolean>,
): Promise<void> {
  const assertCurrent = captureImportSession(deps)
  const read: { item: MediaItem; level: number | null }[] = []
  for (const item of Object.values(deps.actor.snapshot().media_pool).filter(lacksLevel)) {
    try {
      const held = await holds(item)
      assertCurrent()
      if (!held) continue
      const probed = (JSON.parse(await deps.compute.probeMedia(item.path_abs)) as MediaItem).metadata.video
      assertCurrent()
      // The probe answers without streams when ffprobe is not installed; no
      // other file would read differently.
      if (!probed) break
      read.push({ item, level: typeof probed.level === 'number' ? probed.level : null })
    } catch (error) {
      assertCurrent()
      report(item.id, error)
    }
  }
  const pool = deps.actor.snapshot().media_pool
  const levels = Object.fromEntries(read
    .filter(({ item }) => pool[item.id]?.file_hash_blake3 === item.file_hash_blake3)
    .map(({ item, level }) => [item.id, level]))
  if (Object.keys(levels).length > 0) deps.actor.dispatch('fill_media_levels', { levels })
}
