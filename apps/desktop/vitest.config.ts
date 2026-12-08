import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const HERE = path.dirname(fileURLToPath(import.meta.url))

// Vitest reads this config (the build is driven by electron.vite.config.ts).
// The renderer's backend/platform calls go through src/renderer/bridge/* (the
// Electron bridge), resolved via the @ alias just like the build.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Unit tests live under the trees listed in `include` below. The Playwright
  // Electron specs in e2e/ use the Playwright runner (npm run e2e) — keep
  // Vitest from scooping up their *.spec.ts (they fail under Vitest; not Vitest
  // tests). Only add main-process tests for modules that DON'T import `electron`
  // (it can't load under Vitest).
  test: {
    include: [
      'src/renderer/**/*.{test,spec}.{ts,tsx}',
      'src/main/**/*.{test,spec}.{ts,tsx}',
      'src/preload/**/*.{test,spec}.{ts,tsx}',
      'src/shared/**/*.{test,spec}.{ts,tsx}',
      'src/cli/**/*.{test,spec}.{ts,tsx}',
    ],
    // Loads the weftcut-eval wasm before every test file (snap/keyframe/audio
    // math now runs through it). Requires the generated module — the `pretest`
    // npm hook runs build:wasm first. The second file removes each file's
    // tempDir() directories.
    setupFiles: ['./src/renderer/testSetup.ts', './src/main/testing/tempDirSetup.ts'],
    // One temp root per run, removed at its end (docs/agents/testing.md § Temp files).
    globalSetup: ['./src/main/testing/vitestRunTempRoot.ts'],
    // Each test starts from the real globals, env and spied-on functions, so a
    // stub one test forgets to undo cannot change the next test's outcome.
    // Set them in the test or its beforeEach, never in beforeAll.
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    // Same split as the e2e `parallel` project in playwright.config.ts. One worker
    // per logical core starves renders past the 5 s test timeout on many-core
    // hosts; CI's small runners keep the default.
    maxWorkers: process.env.CI ? undefined : '50%',
  },
  resolve: {
    alias: {
      '@': path.resolve(HERE, 'src/renderer'),
    },
  },
})
