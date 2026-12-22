import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { rootComposition } from '../../state/model'
import type { DocumentEvent } from '../document'
import { random, Script, timeline } from '../document/testing/fixture'
import { setup } from '../governor/testing/budgets'
import { startWorker, type Archive } from '../worker'
import { createInspection } from '.'
import { installation } from './policy'

test.for([71, 203, 997])('desktop inspection across editor and workspace changes, seed %i',
  { timeout: 120_000 }, async (seed, context) => {
    const installed = installation(process.cwd(), process.platform, process.env)
    const binary = process.env.WEFTCUT_VIDEO_HOST_BIN ?? installed.binary
    if (!isAbsolute(binary)) throw Error('WEFTCUT_VIDEO_HOST_BIN must be absolute')
    if (!existsSync(binary)) {
      const reason = 'weftcut-video-host missing at the default or WEFTCUT_VIDEO_HOST_BIN path'
      if (process.env.WEFTCUT_REQUIRE_VIDEO_HOST === '1') throw Error(reason)
      context.skip(reason)
    }

    const { options, snapshot } = setup()
    const before = snapshot()
    const children: ChildProcess[] = []
    const guarded = new Set<number>()
    const released = new Set<number>()
    const archives = new Map<bigint, Archive>()
    const outside: unknown[] = []
    const failures: unknown[] = []
    const events: DocumentEvent[] = []
    const lines: string[] = []
    const pick = random(seed)
    const { p, first, other } = timeline()
    const proxy = p.media_pool[first]
    p.settings.prefer_proxies = true
    p.media_pool[other].decode_route = { route: 'direct-export', quick_proxy: proxy.path_abs }
    let script: Script | null = null
    let serving = false
    let position = 0
    let reads = 0
    let probe: 'answer' | 'late' | 'never' = 'answer'
    let late: (() => void) | undefined
    let probing = false
    let wake: (() => void) | undefined
    const host = createInspection({
      project: () => script, budgets: options, exists: existsSync,
      process: {
        ...installed, binary,
        guard(pid) { guarded.add(pid) }, release(pid) { released.add(pid) },
        spawn(file, args, options) {
          const child = spawn(file, args, options)
          children.push(child)
          return child
        },
      },
      files: {
        statAsync: async () => null,
        probeMedia: () => new Promise(resolve => {
          const answer = () => resolve(JSON.stringify(proxy))
          if (probe === 'answer') answer()
          if (probe === 'late') late = answer
          probing = true
          wake?.()
        }),
      },
      resolve: async () => ({ ok: false, lane: null, device: null, reason: 'software' }),
      read: async () => {
        reads++
        if (!serving) outside.push('read')
        return { root_id: p.root_id, composition_id: p.root_id, t_us: position, playing: false }
      },
      start(options) {
        const worker = startWorker(options)
        const observe = worker.observe.bind(worker)
        worker.observe = sample => {
          if (!serving) outside.push(sample)
          return observe(sample)
        }
        return worker
      },
      documentEvent(event) {
        events.push(event)
        if ('view' in event) serving = event.kind === 'serving'
        if (event.kind === 'failed' || event.kind === 'refused') failures.push(event)
        if (event.kind === 'Inspection' && !serving) outside.push(event)
        wake?.()
      },
      workerEvent(worker, event) {
        if (event.kind === 'Failure') failures.push(event)
        if (event.kind === 'Settled') archives.set(worker, event.archive)
        wake?.()
      },
      log: { line(message) { lines.push(message) }, diagnostic() {}, failure() {} },
    })
    context.onTestFinished(() => {
      host.quit()
      for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    })
    async function until(condition: () => boolean) {
      while (!condition()) {
        expect(failures).toEqual([])
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
      }
    }
    const inspect = async (from: number) => until(() => events.slice(from).some(e =>
      e.kind === 'Inspection' && e.body.observation?.audibleUs === BigInt(position)))
    function open() { script = new Script(structuredClone(p)); host.workspaceOpened() }
    function close() { serving = false; host.workspaceChanging(); script = null }
    function edit() { script!.edit(project => { rootComposition(project).width += 2 * (pick(4) + 1) }) }

    host.editorLoaded()
    open()
    await inspect(0)
    const servingLines = lines.filter(line => line.includes('"kind":"serving"'))
    expect(servingLines).toHaveLength(1)
    const report = JSON.parse(servingLines[0].slice('[native-video] '.length))
    expect(report.transport).toBe('planes')
    expect(report.sources).toEqual(expect.arrayContaining([first, other].map(mediaId =>
      expect.objectContaining({ mediaId, decodePath: { lane: 'sw' } }))))
    const actions = ['edit', 'move', 'reload', 'late', 'never', 'change', 'close', 'move', 'burst']
    while (actions.length) {
      const action = actions.splice(pick(actions.length), 1)[0]
      const from = events.length
      position += 1 + pick(50_000)
      if (action === 'edit') edit()
      if (action === 'burst') {
        edit()
        await until(() => events.slice(from).some(e => e.kind === 'staged'))
        edit()
      }
      if (action === 'reload') {
        serving = false
        host.editorGone()
        edit()
        host.editorLoaded()
      }
      if (action === 'change' || action === 'close') {
        close()
        if (action === 'close') {
          await until(() => archives.size === children.length)
          expect(snapshot()).toEqual(before)
        }
        open()
      }
      if (action === 'late' || action === 'never') {
        probing = false
        probe = action
        edit()
        await until(() => probing)
        probe = 'answer'
        edit()
        await turn()
        late?.()
        late = undefined
      }
      await inspect(from)
    }
    if (pick(2)) edit()
    serving = false
    host.quit()
    await until(() => archives.size === children.length)
    expect(guarded).toEqual(new Set(children.map(child => child.pid)))
    expect(released).toEqual(guarded)
    expect(archives.size).toBe(children.length)
    for (const archive of archives.values()) {
      expect(archive.exit, archive.stderr).toEqual({ kind: 'clean', code: 0 })
      expect(archive.bye).toMatchObject({ fatal: null, reportingFailed: false })
    }
    expect(snapshot()).toEqual(before)
    const stopped = { events: events.length, launches: children.length, reads }
    open()
    host.editorLoaded()
    edit()
    await turn()
    expect({ events: events.length, launches: children.length, reads }).toEqual(stopped)
    expect(outside).toEqual([])
    expect(failures).toEqual([])
  })
