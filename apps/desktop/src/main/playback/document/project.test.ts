import { afterEach, beforeEach, expect, test } from 'vitest'
import { writeSourceWindow } from '../../../renderer/layerTiming'
import { setProjectMotifs } from '../../../renderer/render/motifs/catalog'
import { describeMotif } from '../../../renderer/render/native/motif'
import { holdBuiltinMotifs } from '../../../renderer/testing/projectMotifs'
import { addTime, exactTime } from '../../../renderer/timeMapping'
import type { ExactTime } from '../../../shared/timeMapping'
import { mkProject, root } from '../../state/__tests__/fixtures/project'
import { seededGen } from '../../state/ids'
import { applyAddLayer } from '../../state/mutations/add'
import { motifLayerParams } from '../../state/mutations/motif'
import { projectPicture } from './project'

beforeEach(holdBuiltinMotifs)
afterEach(() => setProjectMotifs())

function projectedDescription(motif: string, start?: ExactTime) {
  const id = seededGen()
  const p = mkProject({ idGen: id, root: { fps: { num: 25, den: 1 } } })
  p.motifs[motif] = { uid: id(), revision: null, from: null }
  const params = motifLayerParams(motif, {})
  if (start) writeSourceWindow(params, start, addTime(start, exactTime(400_000)))
  applyAddLayer(p, id, root(p).tracks[0].id, params, 1_000_000, 1_400_000)
  return describeMotif(projectPicture(p, 1).motifs[0])
}

test('a layer-filling Motif placed one second in describes only its ten visible frames', () => {
  expect(projectedDescription('text-fx')).toMatchObject({ frames: 10 })
})

test('a windowed holdable Motif starts inside its animation', () => {
  expect(projectedDescription('lower-third', exactTime(200_000))).toMatchObject({
    startUs: { num: 200_000, den: 1 },
  })
})

test('a countdown keeps its fractional source start through projection and description', () => {
  expect(projectedDescription('countdown', exactTime(1_200_001, 3))).toMatchObject({
    startUs: { num: 1_200_001, den: 3 },
  })
})
