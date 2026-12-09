// The export fault set is closed and every kind is complete: an English
// message naming its subjects and saying each option, options of the error
// model's shapes, a refusal and a job code. The options' tools and arguments
// are checked against the MCP catalog by the error-vocabulary gate, each
// kind's sentence in both UI languages by ExportPanel.test.tsx.
import { describe, expect, it } from 'vitest'
import {
  decodeExportFault, EXPORT_FAULT_KINDS, faultJobCode, faultMessage, faultOptions, faultRefusalCode, faultsData, faultsMessage, faultsOf, faultsRefusalCode, jobFaults,
  type ExportFault, type FaultOption,
} from './exportFault'
import { ALL_EXPORT_FAULTS, EXPORT_FAULT_FIXTURES } from './testing/exportFaults'
import goldenJson from '../../fixtures/export-fault-golden.json'

/** What native/src/export/fault.rs writes, byte for byte (its test pins the
 *  same file), and the fault each message is. */
const golden = goldenJson as unknown as Array<{ message: string; fault: ExportFault }>

const CJK = /[㐀-鿿　-〿＀-￯]/

/** The ids and paths a fault names: every value under a key ending in `_id`,
 *  `_ids` or named `path`. */
function subjects(value: unknown, key = ''): string[] {
  if (typeof value === 'string') return /(_ids?|^path)$/.test(key) ? [value] : []
  if (Array.isArray(value)) return value.flatMap(v => subjects(v, key))
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => k === 'detail' ? [] : subjects(v, k))
  return []
}

/** The words that say `option` in a message. */
function said(option: FaultOption): RegExp {
  switch (option.action) {
    case 'call': return new RegExp(`\\b${option.tool}\\b`)
    case 'read': return new RegExp(option.resource.replace(/[/.]/g, '\\$&'))
    case 'ask_user': return /ask the user/i
    case 'wait': return new RegExp(`wait ${option.retry_after_s} s`)
    case 'new_request_id': return /start_export with a new request_id/
  }
}

describe('every export fault kind', () => {
  it('has a fixture, and the fixtures cover every kind', () => {
    expect(Object.keys(EXPORT_FAULT_FIXTURES).sort()).toEqual([...EXPORT_FAULT_KINDS].sort())
    for (const kind of EXPORT_FAULT_KINDS) expect(EXPORT_FAULT_FIXTURES[kind].length, kind).toBeGreaterThan(0)
  })

  for (const fault of ALL_EXPORT_FAULTS) {
    const label = `${fault.error} ${JSON.stringify(fault).slice(0, 80)}`
    it(`${label}: an English message that names its subjects and every option`, () => {
      const message = faultMessage(fault)
      expect(message, label).not.toMatch(CJK)
      expect(message, label).toMatch(/^[A-Z]/)
      for (const id of subjects(fault)) expect(message, `${label}: names ${id}`).toContain(id)
      const options = faultOptions(fault)
      expect(options.length, label).toBeGreaterThan(0)
      for (const option of options) expect(message, `${label}: says ${JSON.stringify(option)}`).toMatch(said(option))
      // Reusing a request_id answers with the same failed job.
      expect(options, label).toContainEqual({ action: 'new_request_id', tool: 'start_export' })
    })

    it(`${label}: a refusal code of the error model and a job code`, () => {
      expect(['invalid_params', 'invalid_request', 'internal']).toContain(faultRefusalCode(fault))
      expect(faultJobCode(fault), label).toMatch(/^[a-z_]+$/)
    })
  }

  it('a job that only failed to finish offers the retry and the discard of that job, and says them', () => {
    for (const fault of ALL_EXPORT_FAULTS) {
      const ctx = { awaiting_retry_job_id: 'job-7' }
      const options = faultOptions(fault, ctx)
      expect(options).toEqual(expect.arrayContaining([
        expect.objectContaining({ tool: 'retry_export', args: { job_id: 'job-7' } }),
        expect.objectContaining({ tool: 'cancel_export', args: { job_id: 'job-7' } }),
      ]))
      const message = faultMessage(fault, ctx)
      for (const option of options) expect(message, fault.error).toMatch(said(option))
      expect(message).toContain('job-7')
    }
  })

  it('offers the software encoder only for a failed hardware encoder', () => {
    const [hardware, stalled] = EXPORT_FAULT_FIXTURES.EncoderFailed
    expect(faultOptions(hardware!)).toContainEqual({ action: 'call', tool: 'start_export', args: { settings: { hw_accel: 'software' } } })
    expect(JSON.stringify(faultOptions(stalled!))).not.toContain('hw_accel')
  })

  it('a hardware failure recorded on a job offers that job again on software (from_job_id), in words and as the call', () => {
    const ctx = { job_id: 'job-9' }
    for (const fault of EXPORT_FAULT_FIXTURES.EncoderFailed) {
      const rerun = faultOptions(fault, ctx).filter(o => o.action === 'call' && 'from_job_id' in (o.args ?? {}))
      if (fault.encoder?.hardware) {
        expect(rerun, JSON.stringify(fault)).toEqual([{ action: 'call', tool: 'start_export', args: { from_job_id: 'job-9', settings: { hw_accel: 'software' } } }])
        expect(faultMessage(fault, ctx)).toContain('from_job_id job-9 and settings.hw_accel software')
      } else expect(rerun, JSON.stringify(fault)).toEqual([])
    }
  })
})

describe('a Motif frame that failed', () => {
  const [fault] = EXPORT_FAULT_FIXTURES.MotifFrameFailed

  it('offers the Motif to look at, and on a job that job once more (from_job_id), in words and as the calls', () => {
    const ctx = { job_id: 'job-9' }
    const options = faultOptions(fault!, ctx)
    expect(options).toEqual(expect.arrayContaining([
      { action: 'call', tool: 'preview_motif', args: { motif_id: fault!.motif_id }, change: ['local_t_s'] },
      { action: 'call', tool: 'read_motif', args: { motif_id: fault!.motif_id } },
      { action: 'call', tool: 'start_export', args: { from_job_id: 'job-9' } },
    ]))
    const message = faultMessage(fault!, ctx)
    expect(message).toContain(`t_us ${fault!.t_us}`)
    expect(message).toContain(`(${fault!.cause})`)
    expect(message).toContain('from_job_id job-9')
  })

  it('offers no rerun of a job before one exists', () => {
    expect(faultOptions(fault!).filter(o => o.action === 'call' && o.tool === 'start_export')).toEqual([])
  })
})

describe('decodeExportFault reads the tags a lower layer leaves in its text', () => {
  const admission = (reason: string) => `Error invoking remote method 'resources:plan-export': Error: resource-capacity-exceeded: {"availableMiB":372,"kind":"blocked","reason":"${reason}","requestedMiB":414,"revision":3,"workMiB":512}`

  it('admission refusals: busy and pressure wait, a budget too small does not', () => {
    expect(decodeExportFault(new Error(admission('busy')))).toMatchObject({ error: 'ResourceBusy', reason: 'busy' })
    expect(decodeExportFault(new Error(admission('host-pressure')))).toMatchObject({ error: 'ResourceBusy', reason: 'host-pressure' })
    expect(decodeExportFault(new Error(admission('budget-too-small')))).toMatchObject({ error: 'ResourceBudget', plan_reduced: true })
    // The native sentences carry no JSON; one claim over the allowance is no
    // reduced plan.
    const over = decodeExportFault('resource-capacity-exceeded: Requested 6615 MiB working memory exceeds the 4505 MiB allowance; raise the Memory target')
    expect(over).toMatchObject({ error: 'ResourceBudget' })
    expect(over).not.toHaveProperty('plan_reduced')
    expect(decodeExportFault('resource-capacity-exceeded: memory is under pressure')).toMatchObject({ error: 'ResourceBusy', reason: 'pressure' })
  })

  it('the ffmpeg watchdog stall is the encoder failing, with what the failure point knows', () => {
    const fault = decodeExportFault(new Error('ffmpeg stdin: ffmpeg-stalled: no progress for 400 s'), { stream: 'video', codec: 'h264', width: 1920, height: 1080 }, 'native encoder finish')
    expect(fault).toEqual({ error: 'EncoderFailed', stream: 'video', encoder: null, codec: 'h264', bit_depth: null, width: 1920, height: 1080, stage: 'stalled', frames_sent: null,
      detail: 'native encoder finish: ffmpeg stdin: ffmpeg-stalled: no progress for 400 s' })
  })

  it('a Motif tag alone names no kind: the frame read that failed names its Motif (motifStream.ts)', () => {
    const text = "Error invoking remote method 'motif:capture': Error: [motif:timeout] capture step ran past its deadline"
    expect(decodeExportFault(new Error(text))).toEqual({ error: 'ExportFailed', detail: text })
  })

  it('a native fault is read whole from its tag, its own words the detail', () => {
    for (const { message, fault } of golden) expect(decodeExportFault(new Error(message)), message.slice(0, 60)).toEqual(fault)
  })

  it('a native fault behind the IPC wrapper and a step keeps its kind; the step leads its detail', () => {
    const [stalled] = golden
    const fault = decodeExportFault(new Error(`Error invoking remote method 'backend:invoke': Error: ${stalled!.message}`), {}, 'native encoder finish')
    expect(fault).toEqual({ ...stalled!.fault, detail: `native encoder finish: ${stalled!.fault.detail}` })
  })

  it('what the failure point knows fills only what the native fault left unknown', () => {
    const audio = golden.find(g => g.fault.error === 'EncoderFailed' && g.fault.stream === 'audio')!
    const fault = decodeExportFault(audio.message, { stream: 'video', encoder: { engine: 'native', name: null, hardware: null }, codec: 'opus', bit_depth: 16, width: 9, height: 9 })
    expect(fault).toEqual({ ...audio.fault, bit_depth: 16, width: 9, height: 9 })
  })

  it('a tag it cannot read, or naming a kind native code never sends, is ExportFailed', () => {
    for (const text of ['[export-fault] {"error":"EncoderFailed"', '[export-fault] not json', '[export-fault] {"error":"MotifUnavailable","detail":"x"}', '[export-fault] {"error":"DiskFull"}'])
      expect(decodeExportFault(text), text).toEqual({ error: 'ExportFailed', detail: text })
  })

  it('anything else is ExportFailed with its words as the detail', () => {
    expect(decodeExportFault(new Error('pipe closed'), {}, 'audio mix')).toEqual({ error: 'ExportFailed', detail: 'audio mix: pipe closed' })
  })
})

describe('jobFaults', () => {
  it('reads the fault back out of a job record', () => {
    const fault = EXPORT_FAULT_FIXTURES.MediaUnreadable[0]!
    expect(jobFaults({ ...fault, code: 'export_failed', message: faultMessage(fault), options: faultOptions(fault) })).toEqual([fault])
  })
  it('reads every fault of a record the start gate wrote for several, without the record\'s fields', () => {
    const faults = [EXPORT_FAULT_FIXTURES.NoMaterial[0]!, EXPORT_FAULT_FIXTURES.MediaUnavailable[0]!]
    expect(jobFaults({ ...faultsData(faults, { job_id: 'j' }), code: 'export_failed', message: faultsMessage(faults) })).toEqual(faults)
  })
  it('keeps the words of a record without a kind it knows', () => {
    expect(jobFaults({ code: 'export_failed', message: 'pipe closed' })).toEqual([{ error: 'ExportFailed', detail: 'pipe closed' }])
    expect(jobFaults(undefined)).toEqual([{ error: 'ExportFailed' }])
  })
})

// The start gate refuses every cheap fault it found at once (ADR 0192 §3).
describe('several faults together', () => {
  const material = EXPORT_FAULT_FIXTURES.NoMaterial[0]!
  const missing = EXPORT_FAULT_FIXTURES.MediaUnavailable[0]!
  it('one fault is carried and said exactly as it always was', () => {
    expect(faultsMessage([missing])).toBe(faultMessage(missing))
    expect(faultsData([missing])).toEqual({ ...missing, options: faultOptions(missing) })
    expect(faultsRefusalCode([missing])).toBe(faultRefusalCode(missing))
  })
  it('several are each said with their options, the first carried flat, all of them listed', () => {
    const message = faultsMessage([material, missing])
    for (const f of [material, missing]) expect(message).toContain(faultMessage(f))
    expect(faultsData([material, missing])).toEqual({ ...material, options: faultOptions(material),
      faults: [{ ...material, options: faultOptions(material) }, { ...missing, options: faultOptions(missing) }] })
    expect(faultsOf(faultsData([material, missing]))).toEqual([material, missing])
  })
  it('the call is invalid_params only when an argument fixes every fault', () => {
    expect(faultRefusalCode(material)).toBe('invalid_params')
    expect(faultsRefusalCode([material, EXPORT_FAULT_FIXTURES.DestinationRefused[0]!])).toBe('invalid_params')
    expect(faultRefusalCode(missing)).toBe('invalid_request')
    expect(faultsRefusalCode([material, missing])).toBe('invalid_request')
  })
})
