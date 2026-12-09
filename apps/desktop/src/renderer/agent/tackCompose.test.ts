import { beforeEach, describe, expect, it, vi } from 'vitest'

const playhead = vi.hoisted(() => ({ us: 0 }))
vi.mock('../state/playheadProjection', () => ({ focusedPlayheadUs: () => playhead.us }))

import { closeTackCompose, newTackPlace, openTackComposeAt, registerTackDraftAnchor, setTackComposeEnd, setTackComposeRange, setTackComposeText, useTackComposeStore } from './tackCompose'
import { useProjectStore } from '../state/projectStore'
import { useRangeStore } from '../state/rangeStore'
import { ROOT_ID, summaryFixture } from '../testing/summaryFixture'

const S = 1_000_000

describe('where a new tack goes', () => {
  beforeEach(() => {
    useProjectStore.setState({ summary: summaryFixture({ root: { duration_us: 20 * S } }) })
    useRangeStore.setState({ inUs: null, outUs: null })
    playhead.us = 5 * S + 10_000
  })

  it('covers the marked range when both its ends are marked', () => {
    useRangeStore.setState({ inUs: 2 * S, outUs: 4 * S })
    expect(newTackPlace()).toEqual({ compositionId: ROOT_ID, tUs: 2 * S, endTUs: 4 * S })
  })

  it('falls back to the frame under the playhead with one mark or none', () => {
    const atPlayhead = { compositionId: ROOT_ID, tUs: 5 * S, endTUs: null }
    expect(newTackPlace()).toEqual(atPlayhead)
    useRangeStore.setState({ inUs: 2 * S, outUs: null })
    expect(newTackPlace()).toEqual(atPlayhead)
    useRangeStore.setState({ inUs: null, outUs: 9 * S })
    expect(newTackPlace()).toEqual(atPlayhead)
  })
})

describe('the new-tack draft', () => {
  const place = (tUs: number) => ({ compositionId: ROOT_ID, tUs, endTUs: null })
  beforeEach(() => useTackComposeStore.setState({ place: null, text: '', dragArmed: false, anchor: null }))

  it('is one at a time: a new pick drops the open draft, words and all; moving its ends keeps them', () => {
    openTackComposeAt(place(1 * S))
    setTackComposeText('tighten this')
    setTackComposeRange(1 * S, 2 * S)
    expect(useTackComposeStore.getState().text).toBe('tighten this')
    openTackComposeAt(place(3 * S))
    expect(useTackComposeStore.getState()).toMatchObject({ place: place(3 * S), text: '' })

    setTackComposeText('and this')
    closeTackCompose()
    openTackComposeAt(place(1 * S))
    expect(useTackComposeStore.getState().text).toBe('')
  })

  it('counts a pick each time its place is picked, and none when an end moves', () => {
    openTackComposeAt(place(1 * S))
    const pick = useTackComposeStore.getState().pick
    setTackComposeRange(4 * S, 2 * S)
    expect(useTackComposeStore.getState()).toMatchObject({ place: { compositionId: ROOT_ID, tUs: 2 * S, endTUs: 4 * S }, pick })
    setTackComposeRange(3 * S, 3 * S)
    expect(useTackComposeStore.getState()).toMatchObject({ place: place(3 * S), pick })
    openTackComposeAt(place(1 * S))
    expect(useTackComposeStore.getState().pick).toBe(pick + 1)
  })

  it('moves a point by its start and opens it by its end; a range keeps the end not typed', () => {
    openTackComposeAt(place(2 * S))
    setTackComposeEnd('start', 3 * S)
    expect(useTackComposeStore.getState().place).toEqual(place(3 * S))
    setTackComposeEnd('end', 5 * S)
    expect(useTackComposeStore.getState().place).toEqual({ compositionId: ROOT_ID, tUs: 3 * S, endTUs: 5 * S })
    setTackComposeEnd('start', 4 * S)
    expect(useTackComposeStore.getState().place).toEqual({ compositionId: ROOT_ID, tUs: 4 * S, endTUs: 5 * S })
    // Typed past the other end, the two swap names; typed onto it, a point.
    setTackComposeEnd('end', 1 * S)
    expect(useTackComposeStore.getState().place).toEqual({ compositionId: ROOT_ID, tUs: 1 * S, endTUs: 4 * S })
    setTackComposeEnd('end', 1 * S)
    expect(useTackComposeStore.getState().place).toEqual(place(1 * S))
  })

  it('goes with its project, and with its composition', () => {
    openTackComposeAt(place(1 * S))
    setTackComposeText('tighten this')
    useProjectStore.setState({ summary: null })
    expect(useTackComposeStore.getState()).toMatchObject({ place: null, text: '' })

    useProjectStore.setState({ summary: summaryFixture({ root: { duration_us: 20 * S } }) })
    openTackComposeAt({ compositionId: 'not-in-this-project', tUs: 0, endTUs: null })
    useProjectStore.setState({ summary: summaryFixture({ root: { duration_us: 30 * S } }) })
    expect(useTackComposeStore.getState().place).toBeNull()
  })

  it('stays while its composition stays', () => {
    useProjectStore.setState({ summary: summaryFixture({ root: { duration_us: 20 * S } }) })
    openTackComposeAt(place(1 * S))
    useProjectStore.setState({ summary: summaryFixture({ root: { duration_us: 30 * S } }) })
    expect(useTackComposeStore.getState().place).toEqual(place(1 * S))
  })

  it('points at the newest drawing of its range, whatever order old ones unmount in', () => {
    const first = {} as Element, second = {} as Element
    const dropFirst = registerTackDraftAnchor(first)
    const dropSecond = registerTackDraftAnchor(second)
    dropFirst()
    expect(useTackComposeStore.getState().anchor).toBe(second)
    dropSecond()
    expect(useTackComposeStore.getState().anchor).toBeNull()
  })
})
