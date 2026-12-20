import { expect, it } from 'vitest'
import { workerTransport } from './transport'

it('matches the host backend transport for the platform and native video mode', () => {
  expect(workerTransport('win32', '1')).toBe('shared-texture')
  expect(workerTransport('win32', 'viewer')).toBe('shared-texture')
  expect(workerTransport('win32', 'copy')).toBe('planes')
  expect(workerTransport('linux', '1')).toBe('planes')
  expect(workerTransport('darwin', 'viewer')).toBe('planes')
})
