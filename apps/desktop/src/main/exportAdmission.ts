import { resourceBlockError, type ExportAdmission, type ExportPlanRequest, type ExportResourceBlock, type ExportRung } from '../shared/export-resources';

/** Owns one cancellable admission attempt. Native revisions close the lost-wake
 * race. A busy budget is waited out for as long as it takes: only the signal
 * ends the wait. While it waits, the export is queued in the governor
 * (`queue`), so no new background work takes the capacity it waits for.
 *
 * An export too large for the working allowance is not refused there. It
 * steps down (ADR 0206): the same plans alone, against the memory the host
 * can spare; then the low-memory encoder's plans, within the allowance and
 * alone. Only a size no rung admits is refused; native waits instead
 * (`busy`) while running background work holds the memory that would admit
 * it alone. */
export async function admitExport(request: ExportPlanRequest, deps: {
  tryPlan(options: number[], nativeEncoder: boolean, aloneMiB?: number): ExportAdmission;
  /** Host memory an export alone may take now, in MiB; null when unknown. */
  spare(): Promise<number | null>;
  wait(revision: number): Promise<void>;
  release(id: number): void;
  waiting(block: ExportResourceBlock): void;
  /** Enter the governor's export queue; the returned function leaves it. */
  queue(): () => void;
}, signal: AbortSignal): Promise<{ id: number } & ExportRung> {
  let leave: (() => void) | undefined;
  let onAbort: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('Export cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // Abort can race a synchronous successful admission; release before returning.
  interrupted.catch(() => {});
  const encoders = [{ options: request.options, lean: false }, ...(request.lean?.length ? [{ options: request.lean, lean: true }] : [])];
  try {
    for (;;) {
      signal.throwIfAborted();
      let spare: number | null | undefined;
      let busy: ExportResourceBlock | undefined;
      let refused: ExportResourceBlock | undefined;
      rungs: for (const { options, lean } of encoders) {
        for (const alone of [false, true]) {
          if (alone && spare === undefined) {
            spare = await Promise.race([deps.spare(), interrupted]);
            if (spare !== null) spare = Math.max(0, Math.floor(spare));
          }
          if (alone && spare === null) continue;
          const result = deps.tryPlan(options, request.nativeEncoder, ...(alone ? [spare!] : []));
          if (result.kind === 'admitted') {
            if (signal.aborted) { deps.release(result.id); signal.throwIfAborted(); }
            return { id: result.id, index: result.index, alone, lean };
          }
          if (result.reason !== 'budget-too-small') { busy = result; break rungs; }
          refused = result;
        }
      }
      if (!busy) throw resourceBlockError(refused!);
      leave ??= deps.queue();
      deps.waiting(busy);
      await Promise.race([deps.wait(busy.revision), interrupted]);
    }
  } finally {
    leave?.();
    signal.removeEventListener('abort', onAbort!);
  }
}
