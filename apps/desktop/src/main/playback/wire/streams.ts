import type { Readable, Writable } from 'node:stream'
import { Link, type Consumer, type End, type Launch } from './link'

export interface StreamConsumer extends Consumer {
  end(reason: End): void
  io(error: Error): void
}

/** Attach binary pipes and start Hello. The caller owns the streams and process.
 * Only the writer waits for drain. */
export function connect(stdout: Readable, stdin: Writable, launch: Launch, consumer: StreamConsumer) {
  let blocked = false
  let writing = false
  let broken = false
  const link = new Link(launch, consumer, pump)

  function fail(error: Error) {
    if (broken) return
    broken = true
    link.disconnect()
    consumer.io(error)
  }

  function pump() {
    if (writing) return
    writing = true
    try {
      while (!blocked && !broken) {
        const bytes = link.take()
        if (!bytes) break
        blocked = !stdin.write(bytes)
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    } finally {
      writing = false
    }
  }

  stdin.on('error', fail)
  stdout.on('error', fail)
  stdin.on('drain', () => { blocked = false; pump() })
  stdout.once('end', () => consumer.end(link.end()))
  stdout.on('data', (bytes: Buffer) => { if (!broken) link.push(bytes) })
  pump()
  return link
}
