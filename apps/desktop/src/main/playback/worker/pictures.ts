import type { Body, Scope } from '../wire'
import { maxSupplyBytes } from '../wire/codec'
import { PictureRefusal, type Host } from './contract'
import type { Port } from './ledger'
import { check, same } from './resources'

type Request = Body<'PictureRequest'>
type Inputs = Map<bigint, [number, number]>

function bound(q: Request, inputs: Inputs) {
  const extent = inputs.get(q.key)
  check(extent && extent[0] === q.width && extent[1] === q.height, 'answer', 'picture')
}

type Send = (answer: Body<'PictureAnswer'>, bytes?: Uint8Array) => bigint | undefined
interface Pull {
  question: Request
  controller: AbortController
  cancel(): void
  pixels?: Uint8Array
}

export class Pictures {
  private readonly pulls = new Map<bigint, Pull>()
  private readonly sent = new Map<bigint, { serial: bigint, cancel(): void }>()

  constructor(private readonly host: Host, private readonly send: Send, private readonly port: Port) {}

  waiting(scope: Scope) {
    for (const { question } of this.pulls.values()) if (same(question.scope, scope)) return true
    return false
  }

  move({ request, scope }: Body<'PictureOwner'>, inputs: Inputs) {
    const q = this.pulls.get(request)?.question
    check(q && !same(q.scope, scope), 'answer', 'pictureOwner')
    bound(q, inputs)
    q.scope = scope
  }

  ask(question: Request, inputs: Inputs) {
    bound(question, inputs)
    const { key, width, height, request } = question
    const expected = BigInt(width) * BigInt(height) * 4n
    const controller = new AbortController()
    if (!this.port.usable()) {
      this.pulls.set(request, { question, controller, cancel() {} })
      return
    }
    const cancel = this.host.after(this.host.deadlines.graph, () => {
      controller.abort()
      this.answer(pull, 'timeout')
    })
    const pull: Pull = { question, controller, cancel }
    this.pulls.set(request, pull)
    if (expected > maxSupplyBytes) return this.answer(pull, 'bytes')
    if (!this.host.pullPicture) return this.answer(pull, 'noProvider')

    const finish = (bytes: Uint8Array | null) => {
      if (controller.signal.aborted) return
      cancel()
      if (!bytes) return this.answer(pull, 'unavailable')
      if (BigInt(bytes.byteLength) !== expected) return this.answer(pull, 'length')
      pull.pixels = bytes
      this.flush()
    }
    const failed = (error: unknown) => {
      if (!controller.signal.aborted) this.answer(pull, error instanceof PictureRefusal ? error.message : 'error')
    }
    let result
    try { result = this.host.pullPicture({ key, width, height }, controller.signal) }
    catch (error) { return failed(error) }
    if (result instanceof Uint8Array || result === null) finish(result)
    else result.then(finish, failed)
  }

  private flush() {
    if (this.port.uploading) return
    for (const pull of this.pulls.values()) if (pull.pixels) {
      return this.answer(pull, null)
    }
  }

  private answer(pull: Pull, reason: string | null) {
    const { request, width, height } = pull.question
    pull.cancel()
    const serial = this.send({ request, width, height, reason }, pull.pixels)
    pull.pixels = undefined
    if (serial !== undefined) this.sent.set(request, { serial, cancel: this.port.watch('picture', request) })
  }

  received(request: bigint, seen: bigint) {
    const answer = this.sent.get(request)
    check(answer && answer.serial <= seen, 'answer', 'pictureReceived')
    answer.cancel()
    this.sent.delete(request)
    this.pulls.delete(request)
    this.flush()
  }

  withdraw({ scope, request }: Body<'Withdrawn'>) {
    const pull = this.pulls.get(request)
    check(pull && same(pull.question.scope, scope), 'answer', 'pictureWithdrawal')
    this.pulls.delete(request)
    pull.cancel()
    pull.controller.abort()
  }

  cancel() {
    for (const pull of this.pulls.values()) {
      pull.cancel()
      pull.controller.abort()
      pull.pixels = undefined
    }
  }

  clear() {
    this.pulls.clear()
    this.sent.clear()
  }
}
