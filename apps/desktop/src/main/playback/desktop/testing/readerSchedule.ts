import { random } from '../../document/testing/fixture'

export const seeds = [71, 203, 997]

// Fill the entire set before returning an interior loan. Keep the
// oldest reader through a view change and vary the others by seed.
export function readerSchedule(seed: number, count: number) {
  const pick = random(seed)
  const order = Array.from({ length: count }, (_, i) => i)
  const last = order.shift()!
  const first = order.splice(pick(order.length), 1)[0]
  return { first, late: order, last }
}
