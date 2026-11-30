import { describe, it, expect } from 'vitest'
import { createActor } from '../actor'
import { uuidV7Gen } from '../ids'
import { blankProject } from '../model'

describe('project_restore_checkpoint wiring', () => {
  it('command(project_restore_checkpoint) with a bad uuid rejects before mutating', () => {
    const idGen = uuidV7Gen()
    const actor = createActor({ initial: blankProject(idGen, 't'), idGen, clock: () => '2026-01-01T00:00:00.000Z' })
    expect(actor.command('project_create_checkpoint', { label: 'cp1' }).ok).toBe(true)
    expect(actor.command('add_track', {}).ok).toBe(true)
    const before = actor.snapshot()
    const lenBefore = actor.historyView(50).len
    const r = actor.command('project_restore_checkpoint', { checkpointId: 'not-a-uuid' })
    // Refused as a malformed id, not looked up and reported as a missing checkpoint.
    expect(r).toMatchObject({ ok: false, error: { error: 'InvalidArgument', field: 'checkpoint_id' } })
    expect(actor.snapshot()).toBe(before)
    expect(actor.historyView(50).len).toBe(lenBefore)
  })
})
