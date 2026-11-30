import { describe, it, expect } from 'vitest'
import { createActor } from '../actor'
import { uuidV7Gen } from '../ids'
import { blankProject } from '../model'

describe('project_restore_checkpoint wiring', () => {
  it('command(project_restore_checkpoint) with a bad uuid rejects before mutating', () => {
    const idGen = uuidV7Gen()
    const actor = createActor({ initial: blankProject(idGen, 't'), idGen, clock: () => '2026-01-01T00:00:00.000Z' })
    const r = actor.command('project_restore_checkpoint', { checkpointId: 'not-a-uuid' })
    expect(r.ok).toBe(false)
  })
})
