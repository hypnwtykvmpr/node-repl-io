/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OperationError } from './types.js';

export const CONTROL_NOT_SENT_NATIVE = 'control-not-sent';

/** The caller deadline elapsed before any control frame was written. */
export function silentControlNotSentError(): OperationError {
  return {
    code: 'DEADLINE_EXPIRED',
    phase: 'admission',
    message:
      'The control request deadline elapsed before the request was sent.',
    retryable: true,
    certainty: 'proved',
    nativeCode: CONTROL_NOT_SENT_NATIVE,
  };
}

export function isControlNotSentError(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null || Array.isArray(cause))
    return false;
  const fields = cause as Record<string, unknown>;
  return (
    fields['code'] === 'DEADLINE_EXPIRED' &&
    fields['nativeCode'] === CONTROL_NOT_SENT_NATIVE &&
    fields['certainty'] === 'proved'
  );
}
