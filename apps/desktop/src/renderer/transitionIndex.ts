import { soundPartner } from "../shared/soundPartner";
import type { CompositionSummary, LayerSummary, TransitionSummary } from "./ipc";

type Source = Pick<CompositionSummary, "tracks" | "links" | "transitions">;

function buildTransitionIndex(comp: Source) {
  const incident = new Map<string, TransitionSummary[]>();
  for (const tr of comp.transitions) {
    for (const id of [tr.from_layer, tr.to_layer]) {
      const edges = incident.get(id);
      if (edges) edges.push(tr);
      else incident.set(id, [tr]);
    }
  }
  const none: readonly TransitionSummary[] = [];
  const at = (id: string): readonly TransitionSummary[] => incident.get(id) ?? none;

  // Only the outside edges can constrain a window at this join.
  function neighbours(from: LayerSummary, to: LayerSummary) {
    return at(from.id).concat(at(to.id));
  }

  // Preserve composition order for soundPartner when a link has multiple
  // audio members from the same source. A partner may live on another track.
  type Audio = { layer: LayerSummary; media: string };
  const sounds = new Map<string, Audio[]>();
  if (comp.transitions.length && comp.links.length) {
    for (const link of comp.links) {
      const members: Audio[] = [];
      for (const id of link.layer_ids) sounds.set(id, members);
    }
    for (const track of comp.tracks) {
      for (const layer of track.layers) {
        if (layer.params.kind === "Audio") {
          sounds.get(layer.id)?.push({ layer, media: layer.params.media_id });
        }
      }
    }
  }
  function linkedSound(layer: LayerSummary) {
    const members = sounds.get(layer.id);
    if (!members || layer.params.kind !== "VideoClip") return null;
    return soundPartner(layer.params.media_id, members, a => a.media)?.layer ?? null;
  }
  function carriedCrossfade(from: LayerSummary, to: LayerSummary) {
    const a = linkedSound(from);
    const b = linkedSound(to);
    return a && b && at(a.id).some(tr => tr.from_layer === a.id && tr.to_layer === b.id) ? { from: a, to: b } : null;
  }
  return { at, neighbours, carriedCrossfade };
}

// The lanes and cut queries share the immutable composition. Drag landings
// replace the picture spans passed to the queries, never link membership.
const indices = new WeakMap<Source, ReturnType<typeof buildTransitionIndex>>();

export function transitionIndex(comp: Source) {
  let index = indices.get(comp);
  if (!index) {
    index = buildTransitionIndex(comp);
    indices.set(comp, index);
  }
  return index;
}

const layersByTrack = new WeakMap<readonly LayerSummary[], ReadonlyMap<string, LayerSummary>>();

export function trackLayersById(layers: readonly LayerSummary[]): ReadonlyMap<string, LayerSummary> {
  let byId = layersByTrack.get(layers);
  if (!byId) {
    byId = new Map(layers.map(layer => [layer.id, layer]));
    layersByTrack.set(layers, byId);
  }
  return byId;
}
