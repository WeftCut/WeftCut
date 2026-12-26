import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";

// A multiple of three keeps every placement boundary on an integral
// microsecond at both rates. Six bits identify a frame on screen.
export const motifFrames = 39;

export function motifOptions(argv, tracks) {
  const option = (flag, fallback) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] ?? "" : fallback;
  const counts = option("--motifs", "0").split(",");
  if (!counts.every(n => /^\d+$/.test(n) && Number.isSafeInteger(Number(n))))
    throw Error("--motifs needs nonnegative layer counts");
  const layers = counts.map(Number);
  if (tracks?.some(n => !Number.isSafeInteger(n) || n < 0 || (n === 0 && layers.includes(0))))
    throw Error("--tracks needs nonnegative counts and each cell needs a video or Motif");
  const content = option("--motif-content", "sparse");
  if (!["sparse", "dense"].includes(content)) throw Error("--motif-content must be sparse or dense");
  const fps = option("--fps", "30");
  if (!["30", "60"].includes(fps)) throw Error("--fps must be 30 or 60");
  return { layers, content, fps: Number(fps) };
}

// This function is also the script in the project package. Integer bitmap
// glyphs keep font selection and antialiasing out of the captured bytes.
export function drawMotif(data, width, height, frame, dense) {
  data.fill(0);
  if (dense) {
    let state = 0x12345678;
    for (let i = 0; i < data.length; i += 4) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      data[i] = (state + frame * 67) & 255;
      data[i + 1] = (state >>> 8) & 255;
      data[i + 2] = (state >>> 16) & 255;
      data[i + 3] = 255;
    }
  }
  const u = width / 160;
  const box = (x, y, w, h, r, g, b) => {
    for (let j = y * u; j < (y + h) * u; j++) {
      for (let k = x * u; k < (x + w) * u; k++) {
        const i = 4 * (j * width + k);
        data[i] = r;
        data[i + 1] = g + frame;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
    }
  };
  box(8, 60, 62, 13, 12, 12, 22);
  const wave = [[17, 17, 21, 21, 10], [14, 17, 31, 17, 17], [17, 17, 17, 10, 4], [31, 16, 30, 16, 31]];
  wave.forEach((rows, i) => rows.forEach((mask, y) => {
    for (let x = 0; x < 5; x++) if (mask & (16 >> x)) box(11 + 6 * i + x, 63 + y, 1, 1, 252, 210, 250);
  }));
  box(11, 69, 1 + frame, 1, 255, 148, 24);
  // Fixed start and end colours flank a binary counter.
  for (let i = 0; i < 8; i++) {
    const red = ((frame * 2 + 1) >> i) & 1;
    box(36 + 4 * i, 63, 4, 5, red ? 248 : 8, 28, red ? 8 : 248);
  }
}

export function motifPackage({ width, height, fps, content }) {
  const manifest = {
    name: "Wave", size: [width, height], default_duration_s: motifFrames / fps,
    content_duration_s: motifFrames / fps, props_schema: {}
  };
  const html = `<!doctype html><style>body{margin:0;background:transparent}canvas{display:block}</style>
<canvas width="${width}" height="${height}"></canvas><script>
const ctx = document.querySelector("canvas").getContext("2d");
const image = ctx.createImageData(${width}, ${height});
${drawMotif}
motif.define({setup(){}, frame(t, {frame}){
  drawMotif(image.data, image.width, image.height, frame, ${content === "dense"});
  ctx.putImageData(image, 0, 0);
}});
</script>`;
  return { manifest, html };
}

export async function motifScreen(before, after, another) {
  function counter({ png, error }) {
    if (error) return { error };
    try {
      const { data, width, height } = PNG.sync.read(png);
      let code = 0;
      for (let i = 0; i < 8; i++) {
        const p = 4 * (Math.floor(65 * height / 90) * width + Math.floor((38 + 4 * i) * width / 160));
        const [r, g, b, a] = data.subarray(p, p + 4);
        if (!a || Math.max(r, b) <= g || r === b) return { error: "missing Motif counter" };
        if (r > b) code |= 1 << i;
      }
      const frame = code >> 1;
      return (code & 1) && frame < motifFrames ? { frame } : { error: "wrong Motif counter" };
    } catch (e) { return { error: e.message }; }
  }
  const a = counter(before);
  let b = counter(after);
  // Both endpoints can land on the same phase of a short loop.
  if (!a.error && a.frame === b.frame) b = counter(await another());
  const error = a.error ?? b.error ?? (a.frame === b.frame ? "held Motif counter" : null);
  return { before: a, after: b, error };
}

export function motifDisk({ width, height }, { bsize, bavail }) {
  const required = width * height * 4 * motifFrames;
  const available = bsize * bavail;
  // Reserve raw RGBA plus compression overhead, temporary writes and project metadata.
  const minimum = Math.ceil(required * 1.25) + 256 * 1024 ** 2;
  if (!(available >= minimum)) throw Error(`Motif disk needs ${minimum} bytes with margin, available ${available}`);
  return { minimum, available };
}

export function motifCell(spec, seconds, lead = 0) {
  if (!spec.count) return null;
  // Keep the empty seek primer outside the prefetch horizon. Allow two
  // seconds for the play offset and five for the probes around the window.
  const start = Math.max(spec.fps, 3 * Math.ceil((lead + 1) / 3));
  return { ...spec, start, end: start + Math.ceil((seconds + 7) * spec.fps) };
}

export function motifLayout({ count, start, end }) {
  return Array.from({ length: count }, (_, i) => {
    const first = start + 3 * Math.floor(i * (motifFrames / 3) / count);
    return Array.from({ length: Math.ceil((end - first) / motifFrames) }, (_, j) => first + j * motifFrames);
  });
}

export async function bakeMotif(page, projectParent, motif) {
  motif.disk = motifDisk(motif, fs.statfsSync(projectParent));
  const { hashDir, lanes, motifId, frameCount } = await page.evaluate(async ({ manifest, html, layout, fps, frames }) => {
    const invoke = window.api.backend.invoke;
    const api = window.__weftcutTest;
    const { motif_id: motifId } = await invoke("create_motif", {
      source: {
        kind: "empty", name: manifest.name,
        files: [{ path: "manifest.json", text: JSON.stringify(manifest) }, { path: "index.html", text: html }],
      }
    });
    const lanes = [];
    const us = n => Math.round(n * 1e6 / fps);
    for (const starts of layout) {
      const trackId = await invoke("add_track", {});
      const ids = [];
      for (const start of starts) {
        ids.push(await invoke("add_motif", { trackId, motifId, tStartUs: us(start), tEndUs: us(start + frames) }));
      }
      lanes.push({ first: starts[0], ids });
    }
    const layerId = lanes[0].ids[0];
    const deadline = performance.now() + 60_000;
    for (; ;) {
      const project = api.projectStoreSummary();
      const root = project.compositions[project.root_id];
      if (root.width !== manifest.size[0] || root.height !== manifest.size[1] || root.fps_num !== fps || root.fps_den !== 1)
        throw Error("unexpected composition dimensions or rate");
      const ids = new Set(root.tracks.flatMap(t => t.layers.map(l => l.id)));
      if (lanes.every(l => l.ids.every(id => ids.has(id))) && await api.cacheKeyForLayer(layerId)) break;
      if (performance.now() > deadline) throw Error("Motif placements never reached preview");
      await new Promise(requestAnimationFrame);
    }
    const baked = await api.prebakeLayerAndWait({ layerId, expectedFrames: frames, timeoutMs: 300_000 });
    const key = await api.cacheKeyForLayer(layerId);
    // The last file can land before the baker publishes the completed inventory.
    const readyBy = performance.now() + 60_000;
    while ((await invoke("motif_bake_snapshot")).statuses[key]?.phase !== "ready") {
      if (performance.now() > readyBy) throw Error("Motif bake inventory never became ready");
      await new Promise(requestAnimationFrame);
    }
    api.clearMotifCacheKey(key);
    return { ...baked, lanes, motifId };
  }, { ...motifPackage(motif), layout: motifLayout(motif), fps: motif.fps, frames: motifFrames });
  if (frameCount !== motifFrames) throw Error(`unexpected bake of ${frameCount} frames`);
  const bytes = Array.from({ length: frameCount }, (_, i) => fs.statSync(path.join(hashDir, i + ".wfrm")).size);
  Object.assign(motif, { lanes, motifId, frameCount, bytes: bytes.reduce((a, b) => a + b, 0) });
}
