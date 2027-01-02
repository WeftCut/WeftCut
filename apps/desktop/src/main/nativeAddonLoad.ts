// Why a native addon failed to load, in words the user can act on. Pure: the
// startup dialog (entry.ts) and the native-decode reason both read it.

/// A required addon that did not load. Thrown by `requireNativeAddon` so the
/// entry can tell it apart from any other startup failure.
export class NativeAddonLoadError extends Error {
  constructor(readonly addon: string, readonly reasons: string[]) {
    super(`${addon} did not load: ${reasons.join('; ')}`)
    this.name = 'NativeAddonLoadError'
  }
}

export function requireNativeAddon<T>(requireFn: (id: string) => unknown, addon: string): T {
  try {
    return requireFn(addon) as T
  } catch (error) {
    throw new NativeAddonLoadError(addon, loadFailureReasons(error))
  }
}

/// The napi-rs generated loader throws one fixed message about an npm
/// optional-dependency bug whatever went wrong, and chains each failed load
/// attempt (the `.node` dlopen error among them) through `cause`. Those causes
/// are the reasons; the wrapper's own message only when there are none. The
/// loader also tries packages WeftCut never ships (per-platform npm packages,
/// a WASI build), so their "Cannot find module" drops out whenever the `.node`
/// itself left a reason.
export function loadFailureReasons(error: unknown): string[] {
  const reasons: string[] = []
  let cause = error instanceof Error ? error.cause : undefined
  for (let depth = 0; cause != null && depth < 16; depth++) {
    const message = firstLine(cause instanceof Error ? cause.message : String(cause))
    if (message && !reasons.includes(message)) reasons.unshift(message)
    cause = cause instanceof Error ? cause.cause : undefined
  }
  const loaded = reasons.filter(r => !r.startsWith('Cannot find module'))
  if (loaded.length > 0) return loaded
  if (reasons.length > 0) return reasons
  return [firstLine(error instanceof Error ? error.message : String(error))]
}

/// Node appends the require stack after the first line; it names our bundle,
/// not the cause.
function firstLine(message: string): string {
  return message.split(/\r?\n/, 1)[0]!.trim()
}

/// Windows' text for ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION: Smart App Control
/// or a WDAC policy refused a file. Node keeps only the text, not the code, so
/// a localized Windows is matched only through the raw reason shown beside it.
const APPLICATION_CONTROL_BLOCK = /Application Control policy has blocked/i

export const WINDOWS_SIGNING_ISSUE_URL = 'https://github.com/WeftCut/WeftCut/issues/135'

export function nativeLoadFailureNotice(error: NativeAddonLoadError, platform: string): { title: string; body: string } {
  const blocked = platform === 'win32' && error.reasons.some(r => APPLICATION_CONTROL_BLOCK.test(r))
  const lead = blocked
    ? 'Windows Smart App Control or an application control policy blocked one of its files. '
      + `WeftCut's Windows build is not code-signed yet, so the policy refuses it: ${WINDOWS_SIGNING_ISSUE_URL}`
    : 'Reinstall WeftCut. If it still fails, report the reason below.'
  return {
    title: 'WeftCut could not start',
    body: `${lead}\n\n${error.addon}:\n${error.reasons.join('\n')}`,
  }
}
