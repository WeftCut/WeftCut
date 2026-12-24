import type { PreviewGpuBudgetController } from '../../previewGpuBudget'
import type { Body } from '../wire'
import type { Degradation, Denial } from '../worker'

type Quote = Body<'Planned'>
type Preview = Pick<PreviewGpuBudgetController, 'snapshot'>

export function hardwareLimits(preview: Preview): Degradation['limits'] {
  const { sessions, codedPixelArea } = preview.snapshot()
  return { sessions: sessions.max, area: codedPixelArea.max }
}

type Demand = Degradation['limits']

function excess(degrade: Degradation): Denial {
  const reason = degrade.bounds[0]
  return { reason, detail: `Shared slots ${reason} asked=${degrade.asked[reason]} limit=${degrade.limits[reason]}`, degrade }
}

function softwareLayers(clips: Quote['clips'], shared: Map<number, number>, limits: Demand) {
  const layers = new Map<string, Set<number>>()
  for (const { slot, layerId } of clips) {
    if (!shared.has(slot)) continue
    const slots = layers.get(layerId) ?? new Set<number>()
    slots.add(slot)
    layers.set(layerId, slots)
  }
  const area = (slots: number[]) => slots.reduce((sum, slot) => sum + shared.get(slot)!, 0)
  const ranked = [...layers].map(([id, unique]) => {
    const slots = [...unique]
    const largest = slots.reduce((max, slot) => Math.max(max, shared.get(slot)!), 0)
    return { id, slots, largest }
  })
  ranked.sort((a, b) => b.largest - a.largest || (a.id < b.id ? -1 : 1))

  const kept = new Set<number>()
  let pixels = 0
  const software = []
  for (const layer of ranked) {
    const extra = layer.slots.filter(slot => !kept.has(slot))
    const next = pixels + area(extra)
    if (kept.size + extra.length > limits.sessions || next > limits.area) {
      software.push(layer.id)
    } else {
      pixels = next
      for (const slot of extra) kept.add(slot)
    }
  }
  return software
}

export function sharedHeadroom({ slots, clips }: Quote, preview: Preview): { headroom: number } | Denial {
  const shared = new Map<number, number>()
  for (const slot of slots) {
    if (slot.sourceKind === 'd3d11') shared.set(slot.slot, Number(slot.codedPixels))
  }
  if (!shared.size) return { headroom: 0 }
  const limits = hardwareLimits(preview)
  const asked = { sessions: shared.size, area: [...shared.values()].reduce((sum, a) => sum + a, 0) }
  const bounds = (['sessions', 'area'] as const).filter(key => asked[key] > limits[key])
  if (!bounds.length) return { headroom: limits.area - asked.area }
  return excess({ bounds, asked, limits, layerIds: softwareLayers(clips, shared, limits) })
}
