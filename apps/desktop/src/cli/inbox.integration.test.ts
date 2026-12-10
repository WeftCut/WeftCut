// `weftcut inbox` as a host's hook runs it, against the listener the app hosts
// (ADR 0193). The built binary is both the stdio server and the command, and
// this process is the host that started them, so the match by process is the
// one each OS answers from its own process table. Runs the binary
// `npm run build:cli` builds, or the one WEFTCUT_CLI_BIN names (`shimHarness.ts`).
import { exec, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: true, getVersion: () => '0.0.0-test' } }))
// The bearer `writeAuth` puts in the profile the binary reads.
vi.mock('../main/mcp/auth.js', () => ({
  loadOrInitAuth: () => ({ token: 'itest-token', port: 0 }),
  saveAuth: () => {},
  rotateToken: (a: { token: string; port: number }) => a,
}))

import { startMcpHost, type McpHost } from '../main/mcp/index.js'
import { StdioClient, WITNESS_MS, cliTarget, run, shimEnv, writeAuth } from './shimHarness.js'

type Backend = import('@weftcut/core').Backend

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_VERSION = (JSON.parse(fs.readFileSync(path.join(HERE, '../../package.json'), 'utf8')) as { version: string }).version
const target = cliTarget(APP_VERSION)

/// What a hook asks for: the count on stdout when something is new, nothing otherwise.
const COUNT = ['--unread-stdout', '{count}']

vi.setConfig({ testTimeout: 3 * WITNESS_MS })

let tmp: string
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weftcut-inbox-itest-'))
})
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

/// What a case started, ended after it in reverse order: commands and clients before the app.
const cleanups: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  for (const end of cleanups.splice(0).reverse()) await end()
})

interface App {
  host: McpHost
  env: Record<string, string>
  /// The user writes one more message, for every agent.
  write(): void
}

/// The app's listener over a tack store holding `written` user messages, and
/// the profile that names it.
async function startApp(written = 0): Promise<App> {
  const messages = Array.from({ length: written }, (_, i) => i + 1)
  const tsHost = { agent: { tacks: { userMessages: () => messages }, end: () => {} } }
  const host = await startMcpHost({} as Backend, {
    log: { emit: () => {}, currentWorkspace: () => null },
    getTsHost: () => tsHost as never,
  })
  cleanups.push(() => host.close())
  const bind = host.getInfo().bind
  const userData = fs.mkdtempSync(path.join(tmp, 'profile-'))
  writeAuth(userData, Number(bind.slice(bind.lastIndexOf(':') + 1)))
  return {
    host,
    env: shimEnv(userData),
    write: () => {
      messages.push(messages.length + 1)
      host.tacksChanged()
    },
  }
}

async function until(what: string, test: () => boolean): Promise<void> {
  const deadline = Date.now() + WITNESS_MS
  while (!test() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
  if (!test()) throw new Error(`never happened within ${WITNESS_MS} ms: ${what}`)
}

/// This process starts the stdio server, as a host does for its MCP config.
async function connect(app: App): Promise<void> {
  const client = new StdioClient(target, app.env)
  cleanups.push(() => client.dispose())
  await client.initialize()
  await until('the app lists the connection', () => app.host.connectionSnapshot().connections.length === 1)
}

/// `weftcut inbox --check` to its exit; resolves with what it printed.
async function check(app: App, ...flags: string[]): Promise<string> {
  const done = await run(target, ['inbox', '--check', ...COUNT, ...flags], app.env)
  expect(done.status).toBe(0)
  return done.stdout.trim()
}

/// `weftcut inbox --wait`, left running; `printed` resolves at its exit.
function wait(app: App): { child: ChildProcess; printed: Promise<string> } {
  const [command, ...args] = target.argv('inbox', '--wait', ...COUNT)
  const child = spawn(command!, args, { env: app.env, stdio: ['ignore', 'pipe', 'ignore'] })
  let out = ''
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { out += chunk })
  const printed = new Promise<string>((resolve) => child.once('close', () => resolve(out.trim())))
  cleanups.push(async () => {
    child.kill('SIGKILL')
    await printed
  })
  return { child, printed }
}

describe('weftcut inbox against the app\'s listener', () => {
  it('tells a hook of the host that started the stdio server, and not twice', async () => {
    const app = await startApp(1)
    await connect(app)
    expect(await check(app)).toBe('1')
    expect(await check(app)).toBe('')
    app.write()
    expect(await check(app)).toBe('1')
  })

  it('tells the hook the same when the host runs it through a shell', async () => {
    const app = await startApp(1)
    await connect(app)
    const stdout = await new Promise<string>((resolve, reject) => {
      exec(`"${target.bin}" inbox --check --unread-stdout {count}`, { env: app.env }, (error, out) => (error ? reject(error) : resolve(out.trim())))
    })
    expect(stdout).toBe('1')
  })

  it('tells nothing where the host started no stdio server, and everything to a listener for the user', async () => {
    const app = await startApp(1)
    expect(await check(app)).toBe('')
    expect(await check(app, '--all')).toBe('1')
  })

  it('returns a wait when the user writes, and is listed as listening until then', async () => {
    const app = await startApp()
    await connect(app)
    const waiting = wait(app)
    await until('the wait is open', () => app.host.inboxListening().length === 1)
    expect(app.host.connectionSnapshot().connections.map((c) => c.listening)).toEqual([true])
    app.write()
    expect(await waiting.printed).toBe('1')
    await until('the wait is closed', () => app.host.inboxListening().length === 0)
  })

  it('stops being listed when the waiting command is killed', async () => {
    const app = await startApp()
    await connect(app)
    const waiting = wait(app)
    await until('the wait is open', () => app.host.inboxListening().length === 1)
    waiting.child.kill('SIGKILL')
    await until('the app saw the wait end', () => app.host.inboxListening().length === 0)
  })
})
