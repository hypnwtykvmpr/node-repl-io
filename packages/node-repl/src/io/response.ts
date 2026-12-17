import type {
  DrainStatus,
  OperationError,
  OperationRef,
  OperationStatus,
  ResponseMetadata,
  SessionDescriptor,
  ToolResult,
} from './types.js';

const HOST_OPERATIONS_ADVICE =
  'Wait for work to settle. Use io_wait or io_cancel for operations you own, and io_capabilities to see the host limits.';
const SESSION_OPERATIONS_ADVICE =
  'Use io_list to find active operations in this session. Wait with io_wait, stop one with io_cancel, or use a separate session.';
const WORKER_THREADS_ADVICE =
  'Reduce the number of pipeline stages, or ask the installation operator about the worker thread limit shown by io_capabilities.';
const CAPACITY_ADVICE: ReadonlyMap<string, string> = new Map([
  [
    'records',
    'Wait for resolved request records to expire. Use io_capabilities to check retention and session occupancy, and close idle sessions you own so their records can start expiring.',
  ],
  [
    'journal-bytes',
    'Close idle sessions you own and let their records reach retention expiry. If the journal stays full, ask the operator to inspect retained and restart-held work through io_capabilities.',
  ],
  [
    'journal-frame',
    'Use a smaller request or less metadata. Waiting does not change the limit on one journal record.',
  ],
  ['operations.activeGlobal', HOST_OPERATIONS_ADVICE],
  ['operations.activePerSession', SESSION_OPERATIONS_ADVICE],
  ['processes.perSession', SESSION_OPERATIONS_ADVICE],
  ['processes.ptyPerSession', SESSION_OPERATIONS_ADVICE],
  ['streams.perSession', SESSION_OPERATIONS_ADVICE],
  ['processes.global', HOST_OPERATIONS_ADVICE],
  ['streams.global', HOST_OPERATIONS_ADVICE],
  ['processes.ptyGlobal', HOST_OPERATIONS_ADVICE],
  [
    'listeners.global',
    'Close a listener you own with io_listener_close, or wait for a listener slot to free. Use io_capabilities to see the host limit.',
  ],
  [
    'js.admittedGlobal',
    'Use js_status or js_cancel for requests you own. Start another evaluation once the current work settles. io_capabilities shows the host limits.',
  ],
  [
    'js.queuedPerSession',
    'Use js_status or js_cancel for queued requests you own, or wait for the session queue to clear.',
  ],
  [
    'listeners.perSession',
    'Close a listener you own with io_listener_close, wait for a slot to free, or use a separate session.',
  ],
  ['threads.maxWorkers', HOST_OPERATIONS_ADVICE],
  ['threads.blockingPoolPerWorker', WORKER_THREADS_ADVICE],
  [
    'threads',
    'Check the terminal thread requirements against io_capabilities and ask the installation operator to adjust the limits if needed.',
  ],
  [
    'terminal-control',
    'Start a new terminal for further resize commands. The resize history stays with the current terminal.',
  ],
]);

export function capacityNextStep(error: OperationError): string {
  if (
    !error.retryable &&
    error.scope === 'session' &&
    error.dimension !== undefined
  )
    return `Reduce the request to fit the ${error.dimension} limit reported by io_capabilities.`;
  return (
    (error.dimension === undefined
      ? undefined
      : CAPACITY_ADVICE.get(error.dimension)) ??
    (error.retryable
      ? 'Wait for active work or cleanup to finish. Check io_capabilities for limits and io_diagnose for current use before retrying.'
      : 'Check io_capabilities for the relevant limit. Reduce the request or ask the installation operator to review capacity.')
  );
}

/** Sample at emission, including when the enclosed result came from a cache. */
export function responseMetadata(
  session: SessionDescriptor | null = null,
): ResponseMetadata {
  const now = new Date();
  const serverTime = now.toISOString();
  const utcOffsetMinutes = 0 - now.getTimezoneOffset();
  const magnitude = Math.abs(utcOffsetMinutes);
  const localOffset = `${utcOffsetMinutes < 0 ? '-' : '+'}${String(
    Math.floor(magnitude / 60),
  ).padStart(2, '0')}:${String(magnitude % 60).padStart(2, '0')}`;
  return {
    serverTime,
    utcOffsetMinutes,
    visibleText: `Time: ${serverTime} (local UTC${localOffset})`,
    session: session
      ? {
          owner: {
            hostId: session.hostId,
            brokerInstance: session.brokerInstance,
            sessionId: session.sessionId,
            generation: session.generation,
          },
          state: session.state,
          expiresAt: session.expiresAt,
        }
      : null,
  };
}

export function success<T>(
  result: T,
  session: SessionDescriptor | null = null,
): ToolResult<T> {
  return { ok: true, response: responseMetadata(session), result };
}

export function failure(
  error: OperationError,
  session: SessionDescriptor | null = null,
  context: {
    operation?: OperationRef;
    status?: OperationStatus | DrainStatus;
  } = {},
): ToolResult<never> {
  return {
    ok: false,
    response: responseMetadata(session),
    error:
      error.code === 'CAPACITY_EXCEEDED' && error.nextStep === undefined
        ? { ...error, nextStep: capacityNextStep(error) }
        : error,
    ...context,
  };
}
