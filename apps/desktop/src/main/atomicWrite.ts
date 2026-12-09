// apps/desktop/src/main/atomicWrite.ts
//
// Whole-file replacement that a crash or a failed write cannot leave half done:
// the target holds either its previous bytes or the complete new ones. Owns the
// write → fsync → rename sequence and its temp file; `writeFileAtomic` is pure
// over an injected `AtomicWriteIo`, `nodeAtomicWriteIo` binds it to node:fs.
// The workspace adapter's `writeFile` (project.wcpr, pre-upgrade backups) is
// this function.
import fs from 'node:fs'
import path from 'node:path'

/** The file-level steps `writeFileAtomic` composes; node:fs in production. */
export interface AtomicWriteIo {
  /** Creates or truncates the file for writing; returns its descriptor. With
   *  `mode`, the file has those permission bits, new or not. */
  open(path: string, mode?: number): number
  /** Writes all of `data`, a string as UTF-8. */
  write(fd: number, data: string | Uint8Array): void
  /** Flushes the file's data to the device. */
  fsync(fd: number): void
  close(fd: number): void
  /** Replaces `to` with `from` in one step (same directory). */
  rename(from: string, to: string): void
  /** Flushes the directory entry of `path` (the rename) to the device.
   *  Best-effort: a failure here does not undo a replacement that happened. */
  syncDir(path: string): void
  /** Must not throw on a missing file. */
  rm(path: string): void
  /** Blocks the calling thread for `ms`. */
  pause(ms: number): void
}

/** Beside the target, so the rename stays on one volume; a fixed name, so a
 *  temp left by a crash is truncated and renamed away by the next write. Not
 *  `*.wcpr` or `*.json`: nothing that lists a workspace mistakes it for a
 *  project or a backup. */
export const ATOMIC_TEMP_SUFFIX = '.tmp'

/** Rename retry for a target or temp another process holds open. Landmine:
 *  Windows refuses to replace a file opened without FILE_SHARE_DELETE (Defender
 *  and other scanners, the search indexer, sync clients) with
 *  EPERM/EACCES/EBUSY until that handle closes, which is usually within
 *  milliseconds of our own close. The waits block the main thread, so they stay
 *  short and bounded; past them the caller sees the error and the autosave
 *  retries on a later cycle. */
const RENAME_RETRY_PAUSES_MS = [10, 20, 40] as const
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

/** Permission bits for a file only its owner may read: a secret, or what
 *  guards one. Windows maps a mode to the read-only bit, so there it changes
 *  nothing. */
export const OWNER_ONLY_MODE = 0o600

/** Replaces `path` with `data`, a string as UTF-8. On any failure the previous
 *  file stays as it was, the temp file is removed and the original error is
 *  thrown. `mode` is set on the temp before it takes the target's place, so
 *  the file never exists with wider bits, and a wider file it replaces is
 *  narrowed. */
export function writeFileAtomic(
  io: AtomicWriteIo, path: string, data: string | Uint8Array, options: { mode?: number } = {},
): void {
  const temp = path + ATOMIC_TEMP_SUFFIX
  try {
    const fd = io.open(temp, options.mode)
    try {
      io.write(fd, data)
      io.fsync(fd)
    } catch (error) {
      try { io.close(fd) } catch { /* the write's error is the one to report */ }
      throw error
    }
    // Not in a finally: a failed close can be the first report of a failed
    // write, so it aborts the replacement too.
    io.close(fd)
    renameWithRetry(io, temp, path)
  } catch (error) {
    try { io.rm(temp) } catch { /* a leftover temp is overwritten by the next write */ }
    throw error
  }
  // Without it a crash soon after can bring back the previous file: the new
  // bytes are on the device, the name pointing at them may not be yet.
  try { io.syncDir(path) } catch { /* the file is replaced; only its durability is unconfirmed */ }
}

/** Renames `from` to `to`, waiting out the brief holds described above. */
export function renameWithRetry(io: AtomicWriteIo, from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try { io.rename(from, to); return }
    catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (attempt >= RENAME_RETRY_PAUSES_MS.length || code === undefined || !RENAME_RETRY_CODES.has(code)) throw error
      io.pause(RENAME_RETRY_PAUSES_MS[attempt])
    }
  }
}

const pauseCell = new Int32Array(new SharedArrayBuffer(4))

export const nodeAtomicWriteIo: AtomicWriteIo = {
  open: (p, mode) => {
    const fd = fs.openSync(p, 'w', mode)
    // openSync's mode applies only when it creates the file; a temp left by a
    // crash keeps the bits it was made with.
    if (mode !== undefined) {
      try { fs.fchmodSync(fd, mode) } catch (error) { fs.closeSync(fd); throw error }
    }
    return fd
  },
  // writeFileSync on a descriptor loops until every byte is written; a bare
  // writeSync may stop short.
  write: (fd, data) => fs.writeFileSync(fd, data, 'utf8'),
  fsync: (fd) => fs.fsyncSync(fd),
  close: (fd) => fs.closeSync(fd),
  rename: (from, to) => fs.renameSync(from, to),
  // Windows cannot open a directory for fsync; NTFS journals the rename itself.
  syncDir: (p) => {
    if (process.platform === 'win32') return
    const fd = fs.openSync(path.dirname(p), 'r')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  },
  rm: (p) => fs.rmSync(p, { force: true }),
  pause: (ms) => { Atomics.wait(pauseCell, 0, 0, ms) },
}
