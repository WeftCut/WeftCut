import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const buildVersion = JSON.parse(readFileSync(path.join(HERE, 'package.json'), 'utf8')).version as string
let buildCommit = process.env.GITHUB_SHA ?? 'unknown'
try { buildCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: HERE, encoding: 'utf8', windowsHide: true }).trim() }
catch { /* Source archives have no .git directory. */ }

// Content-Security-Policy for the PACKAGED renderer. Injected at build time
// only (`apply: 'build'`) so the Vite dev server / HMR (which needs inline +
// eval + ws) is untouched. The renderer loads no remote content; this blocks
// the real XSS vector (inline / remote <script>) while still allowing wasm
// (mediabunny), blob workers (export), data: fonts/images, and
// the app's own privileged schemes (weftcut-media:, motif:).
//
// `'unsafe-eval'` is allowed because PixiJS generates shader/uniform code with
// `new Function()`, and that codegen is REQUIRED for filters on the WebGPU
// backend: the `pixi.js/unsafe-eval` no-eval polyfill (which let us drop
// `'unsafe-eval'`) renders every filtered object EMPTY on WebGPU (filters work
// on WebGL either way). Since the per-layer effects subsystem needs filters and
// the preview/export prefer WebGPU, we keep WebGPU + real codegen and accept
// `'unsafe-eval'`. The renderer still loads no remote/inline script, so the XSS
// surface stays narrow. See docs/security.md.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: weftcut-media: motif:",
  "font-src 'self' data:",
  "media-src 'self' blob: data: weftcut-media:",
  "connect-src 'self' blob: data: weftcut-media: motif:",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  // The ONE embeddable context: a Motif's own `params.html`, framed by the
  // property panel with `sandbox="allow-scripts"` and no `allow-same-origin`.
  // `'self'` is deliberately absent — the renderer frames no document of its
  // own, so the app bundle stays unembeddable in itself. `motif:` documents
  // carry their own `default-src 'none'` CSP on top of this grant, so the grant
  // widens what may be FRAMED, not what the framed page may reach.
  'frame-src motif:',
].join('; ')

function cspMeta(): Plugin {
  return {
    name: 'weftcut-csp-meta',
    apply: 'build',
    transformIndexHtml() {
      return [
        {
          tag: 'meta',
          attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP },
          injectTo: 'head',
        },
      ]
    },
  }
}

export default defineConfig({
  main: {
    define: {
      'process.env.WEFTCUT_BUILD_COMMIT': JSON.stringify(buildCommit),
      'process.env.WEFTCUT_BUILD_VERSION': JSON.stringify(buildVersion),
      // Main-side E2E seams (the Motif reader utility's read hold) check this;
      // a production build folds them away, like the renderer's VITE_WEFTCUT_E2E.
      'process.env.WEFTCUT_E2E_BUILD': JSON.stringify(process.env.VITE_WEFTCUT_E2E === '1' ? '1' : '0'),
    },
    build: {
      outDir: 'out/main',
      lib: { entry: process.env.VITE_WEFTCUT_E2E === '1'
        ? { index: 'src/main/entry.ts', calibration: 'src/main/calibration-host.ts', hardwareProbe: 'src/main/hardware-probe-host.ts', decodeProbe: 'src/main/decode-probe-host.ts', motifReader: 'src/main/motif-reader-host.ts' }
        : { index: 'src/main/entry.ts', hardwareProbe: 'src/main/hardware-probe-host.ts', decodeProbe: 'src/main/decode-probe-host.ts', motifReader: 'src/main/motif-reader-host.ts' } },
      // Externalize native + node-resolved deps. `@modelcontextprotocol/sdk`
      // ships ESM with subpath `.js` imports (e.g. `…/sdk/server/index.js`);
      // the regex keeps those subpaths external too, so Node resolves them from
      // node_modules at runtime rather than the bundler choking on the subpaths.
      rollupOptions: {
        external: ['@weftcut/core', 'express', 'electron-updater', /^@modelcontextprotocol\/sdk(\/.*)?$/],
      },
    },
  },
  preload: {
    build: {
      outDir: 'out/preload',
      lib: { entry: { index: 'src/preload/index.ts', screenPick: 'src/preload/screenPick.ts', screenRecordingControl: 'src/preload/screenRecordingControl.ts' }, formats: ['cjs'] },
      rollupOptions: { output: { entryFileNames: '[name].js' } },
    },
  },
  renderer: {
    root: path.resolve(HERE, 'src/renderer'),
    plugins: [react(), tailwindcss(), cspMeta()],
    define: {
      'import.meta.env.VITE_WEFTCUT_EDIT_TRACE': JSON.stringify(process.env.WEFTCUT_EDIT_TRACE === '1' ? '1' : '0'),
      'import.meta.env.VITE_WEFTCUT_E2E': JSON.stringify(
        process.env.VITE_WEFTCUT_E2E === '1' ? '1' : '0',
      ),
    },
    resolve: {
      alias: {
        '@': path.resolve(HERE, 'src/renderer'),
      },
    },
    build: {
      target: 'chrome120',
      outDir: 'out/renderer',
      rollupOptions: { input: {
        index: path.resolve(HERE, 'src/renderer/index.html'),
        screenPick: path.resolve(HERE, 'src/renderer/screen-pick.html'),
        screenRecordingControl: path.resolve(HERE, 'src/renderer/screen-recording-control.html'),
        calibration: path.resolve(HERE, 'src/renderer/calibration.html'),
      } },
    },
    server: { port: 1420, strictPort: true },
  },
})
