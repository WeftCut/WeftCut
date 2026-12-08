// Vitest setup file (vitest.config.ts `setupFiles`): removes each file's
// tempDir() directories once its tests are done.
import { afterAll } from 'vitest'
import { removeTempDirs } from './tempDir'

afterAll(removeTempDirs)
