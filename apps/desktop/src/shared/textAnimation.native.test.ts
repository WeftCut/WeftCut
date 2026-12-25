/// <reference types="vite/client" />
import fixture from '../../native/project/tests/textAnimation.json?raw'
import { expect, test } from 'vitest'
import { textAnimationAt } from './textAnimation'

type Case = {
  intro: string | null
  outro: string | null
  duration: number
  size: number
  samples: [number, number, number][]
}
const cases: Case[] = JSON.parse(fixture)

test('native picture fades and travel follow the shipped presets', () => {
  for (const { intro, outro, duration, size, samples } of cases) {
    for (const [t, opacity, dy] of samples) {
      const frame = textAnimationAt(intro, outro, t, duration, size, 1)
      expect(Math.abs(frame.opacity - opacity)).toBeLessThan(1e-10)
      expect(Math.abs(frame.dy - dy)).toBeLessThan(1e-10)
    }
  }
})
