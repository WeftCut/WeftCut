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
 * it alone.
 *
 * A busy budget that only the editor's leases keep full is asked alone
 * before it is waited on: a suspended preview keeps the Motif pictures it
 * shows, so that wait may never end. When the host cannot take the export
 * alone it waits as before, since a lease of the editor's may still end (a
 * capture, a probe); it is neither refused nor moved to the low-memory
 * encoder for it. */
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
        let held: ExportResourceBlock | undefined;
        for (const alone of [false, true]) {
          if (alone && spare === undefined) {
            spare = await Promise.race([deps.spare(), interrupted]);
            if (spare !== null) spare = Math.max(0, Math.floor(spare));
          }
          const result = alone && spare === null ? undefined : deps.tryPlan(options, request.nativeEncoder, ...(alone ? [spare!] : []));
          if (result?.kind === 'admitted') {
            if (signal.aborted) { deps.release(result.id); signal.throwIfAborted(); }
            return { id: result.id, index: result.index, alone, lean };
          }
          if (!alone && result && editorHeld(result)) { held = result; continue; }
          if (result && result.reason !== 'budget-too-small') { busy = result; break rungs; }
          if (held) { busy = held; break rungs; }
          if (result) refused = result;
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

/** Only what the editor holds keeps the plan out of the allowance: it would
 * not fit with every other holder gone. */
function editorHeld(block: ExportResourceBlock): boolean {
  if (block.reason !== 'busy') return false;
  const editor = (block.holders ?? []).reduce((sum, holder) => holder.kind === 'editor' ? sum + holder.mib : sum, 0);
  return editor > 0 && block.requestedMiB > block.workMiB - editor;
}
