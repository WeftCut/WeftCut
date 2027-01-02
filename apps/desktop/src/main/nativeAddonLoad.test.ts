import { describe, expect, it } from 'vitest'
import { NativeAddonLoadError, loadFailureReasons, nativeLoadFailureNotice, requireNativeAddon, WINDOWS_SIGNING_ISSUE_URL } from './nativeAddonLoad'

// Windows' dlopen text: the system message, then the file on its own line.
const BLOCKED_TEXT = 'An Application Control policy has blocked this file.'
const BLOCKED = `${BLOCKED_TEXT}\r\n\\\\?\\C:\\Users\\u\\AppData\\Local\\Programs\\WeftCut\\resources\\app.asar.unpacked\\node_modules\\@weftcut\\core\\index.win32-x64-msvc.node`
const NO_PACKAGE = "Cannot find module '@weftcut/core-win32-x64-msvc'\nRequire stack:\n- C:\\Users\\u\\index.js"
const NO_WASI = "Cannot find module './index.wasi.cjs'\nRequire stack:\n- C:\\Users\\u\\index.js"

// The shape the napi-rs generated loader throws: a fixed message, each failed
// load attempt chained through `cause`, the last attempt outermost.
function napiLoadError(...attempts: string[]): Error {
  const error = new Error('Cannot find native binding. npm has a bug related to optional dependencies (https://github.com/npm/cli/issues/4828).')
  error.cause = attempts.reduce<Error | null>((previous, message) => {
    const e = new Error(message)
    e.cause = previous
    return e
  }, null)
  return error
}

describe('loadFailureReasons', () => {
  it('reports why the .node failed, not the npm hint or packages never shipped', () => {
    expect(loadFailureReasons(napiLoadError(BLOCKED, NO_PACKAGE, NO_WASI))).toEqual([BLOCKED_TEXT])
  })

  it('keeps the missing-module reasons, without require stacks, when nothing else failed', () => {
    expect(loadFailureReasons(napiLoadError(NO_PACKAGE, NO_WASI))).toEqual([
      "Cannot find module '@weftcut/core-win32-x64-msvc'",
      "Cannot find module './index.wasi.cjs'",
    ])
  })

  it('falls back to the error itself when nothing is chained', () => {
    expect(loadFailureReasons(new Error('The specified module could not be found.'))).toEqual(['The specified module could not be found.'])
    expect(loadFailureReasons('boom')).toEqual(['boom'])
  })
})

describe('requireNativeAddon', () => {
  it('returns the module when the require succeeds', () => {
    const mod = { Backend: class {} }
    expect(requireNativeAddon<typeof mod>(() => mod, '@weftcut/core')).toBe(mod)
  })

  it('throws a NativeAddonLoadError naming the addon and its reasons', () => {
    let thrown: unknown
    try {
      requireNativeAddon(() => { throw napiLoadError(BLOCKED) }, '@weftcut/core')
    } catch (e) { thrown = e }
    expect(thrown).toBeInstanceOf(NativeAddonLoadError)
    expect((thrown as NativeAddonLoadError).addon).toBe('@weftcut/core')
    expect((thrown as NativeAddonLoadError).reasons).toEqual([BLOCKED_TEXT])
  })
})

describe('nativeLoadFailureNotice', () => {
  it('names application control and the signing issue when Windows blocked the addon', () => {
    const notice = nativeLoadFailureNotice(new NativeAddonLoadError('@weftcut/core', [BLOCKED_TEXT]), 'win32')
    expect(notice.body).toContain('Smart App Control')
    expect(notice.body).toContain(WINDOWS_SIGNING_ISSUE_URL)
    expect(notice.body).toContain(BLOCKED_TEXT)
  })

  it('shows the raw reasons without blaming application control otherwise', () => {
    const missing = new NativeAddonLoadError('@weftcut/core', ['The specified module could not be found.'])
    for (const [error, platform] of [[missing, 'win32'], [new NativeAddonLoadError('@weftcut/core', [BLOCKED_TEXT]), 'linux']] as const) {
      const notice = nativeLoadFailureNotice(error, platform)
      expect(notice.body).not.toContain('Smart App Control')
      expect(notice.body).toContain(error.reasons[0])
    }
  })
})
