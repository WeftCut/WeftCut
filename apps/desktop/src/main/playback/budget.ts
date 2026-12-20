import { randomUUID } from 'node:crypto'
import { HW_BUDGET_EXCEEDED } from '../../shared/ipc'
import { resourceAllocation } from '../../shared/resource-policy'
import { gpuBufferBudget } from '../gpuBufferBudget'
import { reservePreviewDecoder } from '../previewGpuBudget'
import { workerTransport } from './transport'

export interface Plan {
  type: 'plan'
  width: number
  height: number
  inputs: [number, number][]
  sceneBytes?: number
}

// Bytes per pixel; the same two constants as `native/video`.
const RGBA8_BYTES = 4
const WORKING_BYTES = 8

export function sceneBytes(plan: Plan) {
  const bytes = plan.sceneBytes ?? 0
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw Error('Invalid native scene size')
  return bytes
}

const copiesPlanes = () => workerTransport() === 'planes'

/** A decoder slot's textures in RGBA8 pictures, as `Backend::slot_bytes` in
 * `native/engine` counts them. */
const slotPictures = () => copiesPlanes() ? 3 : 2

function reserveCursor(id: string, width: number, height: number, pictures: number) {
  return reservePreviewDecoder(id, width, height, pictures, copiesPlanes() ? 'copy' : 'shared')
}

function area(width: number, height: number) {
  if (![width, height, width * height * RGBA8_BYTES].every(n => Number.isSafeInteger(n) && n > 0))
    throw Error('Invalid native picture extent')
  return width * height
}

/** The handed-over picture and the working picture it is converted from. */
export function outputTextureBytes(width: number, height: number) {
  return area(width, height) * (RGBA8_BYTES + WORKING_BYTES)
}

/** Each input is the peak area assigned to one reusable decoder slot.
 * Hold all credits until the process closes, including during cancellation. */
export function reserveVideo(plan: Plan) {
  const key = randomUUID()
  const releases: (() => void)[] = []
  function release() {
    while (releases.length) {
      try { releases.pop()!() }
      catch (error) { console.warn('Native video release failed', error) }
    }
  }
  try {
    const outputBytes = outputTextureBytes(plan.width, plan.height) + sceneBytes(plan)
    if (!Array.isArray(plan.inputs)) throw Error('Missing video inputs')
    let pixels = 0
    for (const [i, [width, height]] of plan.inputs.entries()) {
      pixels += area(width, height)
      releases.push(reserveCursor(key + '/' + i, width, height, slotPictures()).release)
    }
    const target = gpuBufferBudget.reserve('preview', outputBytes)
    if (!target) throw Error(HW_BUDGET_EXCEEDED)
    releases.push(() => gpuBufferBudget.release(target))
    const decoders = plan.inputs.length
    const workers = Math.min(decoders, resourceAllocation().task_threads)
    return { grant: { workers, decoders, pixels, textureBytes: outputBytes + pixels * RGBA8_BYTES * slotPictures() }, release }
  } catch (error) {
    release()
    throw error
  }
}

/** A slot belongs to a cursor, including when two cursors share a file.
 * Retained slots survive a revision only after the worker reports them. */
export function viewerCredits() {
  const live = new Map<number, () => void>()
  let loan: (() => void) | undefined
  let inputs: Plan['inputs'] = []
  let canPrepare = false

  function release(slots: number[], spare = false) {
    if (spare) { loan?.(); loan = undefined; return }
    for (const slot of slots) { live.get(slot)?.(); live.delete(slot) }
  }

  function acquire(slots: number[], spare = false) {
    if (spare && (!canPrepare || loan || slots.length !== 1)) return false
    const added: number[] = []
    try {
      for (const slot of slots) {
        if (!spare && live.has(slot)) continue
        const [width, height] = inputs[slot]!
        const lease = reserveCursor(randomUUID(), width, height, spare ? 1 : slotPictures())
        if (spare) loan = lease.release
        else { live.set(slot, lease.release); added.push(slot) }
      }
      return true
    } catch {
      release(added)
      return false
    }
  }

  return {
    release, acquire,
    reconcile(plan: Plan, retained: number[], workers: number) {
      area(plan.width, plan.height)
      for (const [w, h] of plan.inputs) area(w, h)
      release([...live.keys()].filter(slot => !retained.includes(slot)))
      for (const slot of live.keys()) {
        if (inputs[slot]![0] !== plan.inputs[slot]![0] || inputs[slot]![1] !== plan.inputs[slot]![1])
          throw Error('Changed decoder retained')
      }
      inputs = plan.inputs
      canPrepare = workers > inputs.length
      if (!acquire(retained)) throw Error(HW_BUDGET_EXCEEDED)
    },
    clear() { release([], true); release([...live.keys()]) },
  }
}
