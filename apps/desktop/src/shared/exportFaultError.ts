// apps/desktop/src/shared/exportFaultError.ts
//
// A failure that already knows its export fault (ADR 0192): thrown where the
// kind and its subjects are known, read back at the runner's catch sites, and
// carried across the export Worker's `error` event as `{ message, fault }`.
import { faultCause, type ExportFault } from './exportFault'

export class ExportFaultError extends Error {
  constructor(readonly fault: ExportFault) {
    // A reader of the message alone (`render_frames`) still gets the cause.
    super(faultCause(fault));
    this.name = 'ExportFaultError';
  }
}

/** The fault `error` was thrown with, or null when it carries none. */
export const thrownFault = (error: unknown): ExportFault | null => error instanceof ExportFaultError ? error.fault : null;
