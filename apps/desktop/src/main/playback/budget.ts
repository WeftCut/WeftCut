import { randomUUID } from 'node:crypto'
import { HW_BUDGET_EXCEEDED } from '../../shared/ipc'
import { resourceAllocation } from '../../shared/resource-policy'
import { gpuBufferBudget } from '../gpuBufferBudget'
import { reservePreviewDecoder } from '../previewGpuBudget'

export interface Plan {
  type: 'plan'
  width: number
  height: number
  inputs: [number, number][]
}

function area(width: number, height: number) {
  if (![width, height, width * height * 4].every(n => Number.isSafeInteger(n) && n > 0))
    throw Error('Invalid native picture extent')
  return width * height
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
    const outputBytes = area(plan.width, plan.height) * 4
    if (!Array.isArray(plan.inputs) || !plan.inputs.length) throw Error('Missing video inputs')
    let pixels = 0
    for (const [i, [width, height]] of plan.inputs.entries()) {
      pixels += area(width, height)
      // One conversion target and one texture sampled by the compositor.
      releases.push(reservePreviewDecoder(key + '/' + i, width, height, 2).release)
    }
    const target = gpuBufferBudget.reserve('preview', outputBytes)
    if (!target) throw Error(HW_BUDGET_EXCEEDED)
    releases.push(() => gpuBufferBudget.release(target))
    const decoders = plan.inputs.length
    const workers = Math.min(decoders, resourceAllocation().task_threads)
    return { grant: { workers, decoders, pixels, textureBytes: outputBytes + pixels * 8 }, release }
  } catch (error) {
    release()
    throw error
  }
}
