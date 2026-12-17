/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  sessionHandle,
  parseSessionHandle,
  withSessionHandle,
} from './handles.js';
export {
  sessionHandle,
  descriptorHandle,
  parseSessionHandle,
  type ParsedSessionHandle,
  type SessionHandleOwner,
} from './handles.js';

import type {
  AdmissionCandidate,
  AdmissionDecision,
  AdmissionRecord,
  AdmissionService,
  RecordExpectation,
  SessionKernelIdentity,
  TransitionDecision,
} from '../io/admission-types.js';
import { createDefaultLimits } from '../io/limits.js';
import { processHandleCount } from '../io/native-ownership.js';
import { processTreeService } from '../io/process-tree.js';
import { isRequestId } from '../io/validation.js';
import type { ManagedIoHostContext } from '../io/kernel-io-contract.js';
import type { ManagedIoCellContext } from '../io/kernel-io-bridge.js';
import type {
  ArtifactReceipt,
  BrokerInstance,
  CapabilitySet,
  CapabilityName,
  ErrorCode,
  HostId,
  JsCancelResult,
  JsResult,
  JsStatus,
  LimitSet,
  OperationError,
  OperationId,
  OperationRef,
  Owner,
  ResetResult,
  ResourceUsage,
  SessionCloseResult,
  SessionCapacityHolder,
  SessionDescriptor,
  SessionId,
  SessionPage,
  SessionState,
  TerminalState,
} from '../io/types.js';
import { CAPABILITY_NAMES, ERROR_CODES } from '../io/types.js';
import type { KernelExecution, KernelControlResult } from './kernel-adapter.js';
import { KernelAdapter } from './kernel-adapter.js';
import {
  ManagedOperationSet,
  freezeCapture,
  type ManagedOperationLease,
  type ManagedResources,
  type ManagedCapture,
  type EndpointClaimHandle,
  type ListenerClaimHandle,
} from './managed-operations.js';
import type {
  NodeReplExecOutcome,
  NodeReplTextEvent,
} from '../kernel-manager.js';
import type { NodeReplSecurityPolicy } from '../security-policy.js';
import {
  OperationFailure,
  SessionScheduler,
  operationError,
  type OperationPhase,
  type SessionDiagnosticsObserver,
} from './scheduler.js';

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

export interface JsExecRequest {
  requestId: string;
  code: string;
  timeoutMs?: number;
  title?: string;
  queueTimeoutMs?: number;
}

export interface SessionOpenRequest {
  requestId: string;
  cwd: string;
  label?: string;
  envPatch?: Readonly<Record<string, string | null>>;
}

export interface SessionUpdatePatch {
  cwd?: string;
  envPatch?: Readonly<Record<string, string | null>>;
}

export interface SessionListRequest {
  cursor?: string;
  includeClosed?: boolean;
  /** The caller's client tag; sessions tagged with another key are hidden. */
  clientKey?: string;
  /** Operator view: list every client's sessions with an owner marker. */
  allClients?: boolean;
}

export type SessionResult<T> =
  | { ok: true; result: T }
  | { ok: false; error: OperationError };

/** The adapter surface the registry needs; I5's KernelAdapter satisfies it. */
export interface KernelControl {
  start(request: {
    code: string;
    timeoutMs: number;
    maxTimeoutMs?: number;
    signal?: AbortSignal;
    managedIo?: ManagedIoHostContext;
  }): KernelExecution;
  getGeneration(): number;
  /** Pure cached observation for this adapter's current kernel, never a query. */
  usage?(): ResourceUsage | null;
  getCleanupState(): {
    complete: boolean;
    certainty: 'proved' | 'uncertain';
    pendingProcessIds: number[];
  };
  reconcileCleanup(): {
    complete: boolean;
    certainty: 'proved' | 'uncertain';
    pendingProcessIds: number[];
  };
  reset(): Promise<KernelControlResult>;
  close(): Promise<KernelControlResult>;
}

/** Optional host facilities an adapter may expose for pre-execution setup. */
interface AdapterHostContext {
  readonly manager?: {
    getKernelPid?(): number | null;
    addModuleRoot?(path: string): Promise<{ path: string; added: boolean }>;
    getModuleRoots?(): string[];
  };
}

export interface AdapterOptions {
  cwd: string;
  homeDir: string;
  tmpRootDir: string;
  policy: NodeReplSecurityPolicy;
  readableRoots: string[];
  envBaseline: NodeJS.ProcessEnv;
  desktopOwner?: () => { sessionId: string; generation: number };
  beforeKernelInit?: (pid: number) => Promise<void>;
  preloadCua?: boolean;
  moduleRoots?: string[];
}

export interface SessionRuntimeContext {
  readonly homeDir: string;
  readonly tmpRootDir: string;
  readonly policy: NodeReplSecurityPolicy;
  readonly readableRoots: readonly string[];
  /** Captured once; each session receives its own clone. */
  readonly envBaseline: NodeJS.ProcessEnv;
  /** Configured import roots; registered before the first evaluation. */
  readonly moduleRoots?: readonly string[];
  /** Forward the legacy CUA preload decision to the kernel adapter. */
  readonly preloadCua?: boolean;
  /**
   * Managed operations this session still owns. A non-zero count keeps the
   * session reservation and prevents a false completed-cleanup claim.
   */
  readonly managedOperations?: { count(sessionId: SessionId): number };
  /**
   * Receipts of the operations a cell started, read at settlement. The host
   * owns the broker read; an unreadable record contributes nothing.
   */
  readonly operationArtifacts?: (
    session: string,
    operation: string,
  ) => readonly ArtifactReceipt[];
  readonly managedIo?: (cell: ManagedIoCellContext) => ManagedIoHostContext;
  readonly createAdapter?: (options: AdapterOptions) => KernelControl;
  readonly captureKernel?: (pid: number) => SessionKernelIdentity | null;
  readonly now?: () => number;
  /** Idle expiry; the reviewed default is sixty minutes. */
  readonly idleExpiryMs?: number;
  readonly defaultIdleExpiryMs?: number;
  readonly sessionCapacity?: () => {
    used: number;
    restartHeld: number;
    restartNextStep: string | null;
    restartRetryAfterMs: number | null;
  };
}

/**
 * Durable reservation keys. They are opt-in because the admission service
 * rejects keys without configured capacity: the registry never invents one.
 */
export interface SessionReservations {
  readonly session?: string | null;
  readonly evaluation?: string | null;
}

export interface SessionRegistryOptions {
  readonly admission: AdmissionService;
  readonly hostId: HostId;
  readonly brokerInstance: BrokerInstance;
  readonly limits: LimitSet;
  /**
   * The measured capability set. Required: a server that forgets it would
   * otherwise advertise a JS-only surface while every tool stays registered.
   */
  readonly capabilities: CapabilitySet;
  readonly nativeBackend?: SessionDescriptor['backend']['native'];
  readonly runtime: SessionRuntimeContext;
  readonly reservations?: SessionReservations;
  /** Optional bounded observer; failures here never affect the lifecycle. */
  readonly diagnostics?: SessionDiagnosticsObserver;
}

export const DEFAULT_IDLE_EXPIRY_MS = 60 * 60_000;
/**
 * How long another client's session must have been quiet before an operator
 * may reclaim it. Short enough for a jammed hub, long enough that a live agent
 * is never closed out from under itself.
 */
export const OPERATOR_IDLE_MS = 10 * 60_000;
const RESULT_CACHE_MAX = 256;
const PAGE_MAX = 100;
/**
 * The Node reference capability report: JavaScript only, every native feature
 * unavailable. Callers pass it explicitly; the registry no longer substitutes
 * it, so a forgotten set fails to compile instead of shrinking the surface.
 */
export function createSessionCapabilities(): CapabilitySet {
  const features = {} as Record<
    CapabilityName,
    CapabilitySet['features'][CapabilityName]
  >;
  for (const name of CAPABILITY_NAMES) {
    features[name] =
      name === 'js.session' || name === 'js.evaluation.cancel'
        ? { supported: true, detail: 'Node reference backend' }
        : { supported: false, reason: 'not-implemented' };
  }
  return { features };
}

/** One caller at a time; the fence is a promise chain, not a timer. */
export class SerialFence {
  private tail: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => held);
    await previous;
    return release;
  }
}

type SettlementOutcome =
  | { kind: 'committed' }
  | { kind: 'uncertain'; error: OperationError }
  | { kind: 'rejected'; error: OperationError };

const KERNEL_CLEANUP_NEXT_STEP =
  'Use session_list to find the current handle, then session_close to close it. Run js without a session to reopen your default, or use session_open for a new explicit session.';

interface ExecutionRecord {
  requestId: string;
  executionId: string;
  phase: 'queued' | 'running' | 'terminal';
  startedAt: number | null;
  finishedAt: number | null;
  terminal: TerminalState | null;
  outputByteCount: number;
  controller: AbortController | null;
  withdraw: (() => 'withdrawn' | 'running' | 'unknown') | null;
  /** Admission record expectation; advanced when the dispatch commits. */
  expectation: RecordExpectation | null;
  /** Single-use token, consumed at real dispatch and nowhere earlier. */
  startToken: string | null;
  dispatched: boolean;
  cancelledByUser: boolean;
  managerGeneration: number;
  requiresCleanupBarrier: boolean;
  terminalCommitted: boolean;
  resolved: boolean;
  durableLookup: AdmissionCandidate['lookup'] | null;
  /** The shared completion a duplicate identical request observes. */
  completion: Promise<SessionResult<JsResult>> | undefined;
  /** Local settlement barrier used by cancellation timing. */
  settled: Promise<void>;
  resolveSettled: () => void;
  settlement: Promise<SettlementOutcome> | undefined;
  replacement: Promise<boolean> | undefined;
  affectedOperations: string[];
  operations: OperationRef[];
}

interface SessionEntry {
  sessionId: SessionId;
  generation: number;
  state: SessionState;
  /**
   * The hub client key stamped on the call that opened this session, or '' when
   * the caller carried none. Memory only: sessions do not survive a restart.
   */
  readonly clientKey: string;
  /** Opened by the broker on a client's behalf, never by an explicit request. */
  readonly implicit: boolean;
  label: string | null;
  cwd: string;
  envBaseline: NodeJS.ProcessEnv;
  envBaselineId: string;
  configVersion: number;
  createdAt: number;
  lastActivityAt: number;
  expiresAtMs: number | null;
  idleWindowMs: number;
  adapter: KernelControl;
  adapterRetirement: 'resetting' | 'reset' | 'closing' | 'closed' | null;
  /** Logical session generation whose kernel observations may be published. */
  usageGeneration: number;
  /** Config version the current adapter was constructed with. */
  adapterConfigVersion: number;
  rootsRegistered: boolean;
  scheduler: SessionScheduler;
  fence: SerialFence;
  executions: Map<string, ExecutionRecord>;
  pendingAdmissions: Set<string>;
  pendingCancellations: Set<string>;
  managed: ManagedOperationSet;
  openExpectation: RecordExpectation | null;
  /** Consumed once, before the first possible kernel start. */
  openStartToken: string | null;
  openTerminal: boolean;
  reservationHeld: boolean;
  cleanupPromise: Promise<void> | undefined;
  cleanupComplete: boolean;
}

export class SessionRegistry {
  private readonly sessions = new Map<SessionId, SessionEntry>();
  private readonly results = new Map<string, SessionResult<JsResult>>();
  private readonly capacityFence = new SerialFence();
  private readonly limits: LimitSet;
  private readonly capabilities: CapabilitySet;
  private readonly adapterFactory: NonNullable<
    SessionRuntimeContext['createAdapter']
  >;
  private readonly now: () => number;
  private readonly idleExpiryMs: number;
  private readonly reservations: SessionReservations;
  /** The creation-time identity last resolved for each session's kernel pid. */
  private readonly kernelIdentities = new WeakMap<
    SessionEntry,
    { pid: number; createdAt: number }
  >();
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(private readonly options: SessionRegistryOptions) {
    this.limits = options.limits ?? createDefaultLimits();
    this.capabilities = options.capabilities;
    this.now = options.runtime.now ?? Date.now;
    this.idleExpiryMs = options.runtime.idleExpiryMs ?? DEFAULT_IDLE_EXPIRY_MS;
    this.reservations = options.reservations ?? {};
    this.adapterFactory =
      options.runtime.createAdapter ??
      ((adapterOptions) => new KernelAdapter(adapterOptions));
  }

  async open(
    request: SessionOpenRequest,
    options: { clientKey?: string; implicit?: boolean } = {},
  ): Promise<SessionResult<SessionDescriptor>> {
    if (this.disposed) {
      return this.failure('INTERNAL', 'close', 'The registry is disposed.');
    }
    if (!isRequestId(request.requestId)) {
      return this.failure(
        'ARGUMENT_INVALID',
        'admission',
        'requestId must be a UUIDv7, or r1.<milliseconds>.<32 lowercase hex digits>.',
      );
    }
    // Identity uses caller parameters, not a fresh filesystem/environment
    // snapshot. An identical retry still resolves after its cwd disappears or
    // the installation restarts with a changed inherited environment.
    const envPatch = Object.fromEntries(
      Object.entries(request.envPatch ?? {}).map(([key, value]) => [
        process.platform === 'win32' ? key.toUpperCase() : key,
        value,
      ]),
    );
    const hash = this.hash({
      kind: 'session',
      cwd: path.resolve(request.cwd),
      label: request.label ?? null,
      envPatch,
    });
    const release = await this.capacityFence.acquire();
    try {
      // Intake revocation is rechecked under the same fence dispose uses for
      // its accounting, so a concurrent shutdown cannot be overtaken.
      if (this.disposed) {
        return this.shuttingDown();
      }
      // A retained identity resolves before fresh capacity, cwd or state
      // checks: a duplicate open must not need a second admitted slot.
      let retained: AdmissionRecord | null;
      try {
        retained = await this.options.admission.lookup(request.requestId);
      } catch (error) {
        // The durable service reports an in-flight commit as a structured
        // uncertain error rather than null; the open cannot decide safely.
        const detail = error as OperationError;
        if (typeof detail?.code === 'string') {
          return {
            ok: false,
            error: { ...detail, certainty: 'uncertain' },
          };
        }
        throw error;
      }
      if (retained !== null) {
        if (retained.canonicalHash !== hash) {
          return this.failure(
            'REQUEST_CONFLICT',
            'admission',
            'The requestId is retained with different parameters.',
            { requestId: request.requestId },
          );
        }
        if (retained.lookup.lookupKind !== 'session') {
          return this.failure(
            'REQUEST_CONFLICT',
            'admission',
            'The requestId is retained with another semantic kind.',
            { requestId: request.requestId },
          );
        }
        const live = this.sessions.get(retained.lookup.session.sessionId);
        if (live === undefined) {
          return {
            ok: true,
            result: withSessionHandle(retained.lookup.session),
          };
        }
        this.refresh(live, this.now());
        return { ok: true, result: this.descriptor(live) };
      }
      const resolved = this.resolveCwd(request.cwd);
      if (resolved === null) {
        return this.failure(
          'FILE_NOT_FOUND',
          'admission',
          'cwd does not resolve to an existing directory.',
        );
      }
      await this.refreshCapacity();
      const admitted = this.admittedCount();
      if (admitted >= this.limits.sessions.maxAdmitted)
        return this.sessionCapacityError(options.clientKey);
      const sessionId = `s-${randomUUID()}` as SessionId;
      const generation = 1;
      const at = this.now();
      const idleWindowMs =
        options.implicit === true
          ? (this.options.runtime.defaultIdleExpiryMs ?? this.idleExpiryMs)
          : this.idleExpiryMs;
      const envBaseline = this.snapshotEnv(request.envPatch);
      const preview: SessionDescriptor = withSessionHandle({
        hostId: this.options.hostId,
        brokerInstance: this.options.brokerInstance,
        sessionId,
        generation,
        label: request.label ?? null,
        cwd: resolved,
        envBaselineId: this.envBaselineId(envBaseline),
        configVersion: 1,
        state: 'open',
        backend: this.backendDescriptor(),
        capabilities: this.capabilities,
        limits: this.limits,
        activeJobs: 0,
        usage: { rssBytes: null, cpuMs: null, openHandles: null },
        protocolVersion: this.limits.protocolVersion,
        createdAt: new Date(at).toISOString(),
        lastActivityAt: new Date(at).toISOString(),
        expiresAt: new Date(at + idleWindowMs).toISOString(),
      });
      const lookup: AdmissionCandidate['lookup'] = {
        lookupKind: 'session',
        session: preview,
      };
      const decision = await this.options.admission.admitOrResolve({
        requestId: request.requestId,
        kind: 'session',
        canonicalHash: hash,
        owner: null,
        workerIncarnation: null,
        configVersion: 1,
        lookup,
        reservations: this.sessionReservation() ?? {},
      });
      if (decision.kind !== 'committed') {
        if (
          decision.kind === 'rejected' &&
          decision.error.code === 'CAPACITY_EXCEEDED' &&
          decision.error.dimension === this.reservations.session
        )
          return this.sessionCapacityError(options.clientKey, decision.error);
        return this.mapDecision(decision, 'admission');
      }
      // A shutdown that started while the admission was in flight revokes the
      // session before any kernel exists; the durable record is settled lost.
      if (this.disposed) {
        const settled = await this.settleRevokedOpen(decision.record);
        return settled.kind === 'committed'
          ? this.shuttingDown()
          : { ok: false, error: settled.error };
      }
      // The desktop owner is read when each kernel starts, so a replacement
      // kernel is identified by the generation it was started for.
      const opened: { entry?: SessionEntry } = {};
      const adapter = this.createAdapter(
        resolved,
        envBaseline,
        () => ({
          sessionId,
          generation: opened.entry?.generation ?? generation,
        }),
        () => opened.entry!,
      );
      const entry: SessionEntry = {
        sessionId,
        generation,
        state: 'open',
        clientKey:
          typeof options.clientKey === 'string'
            ? options.clientKey.slice(0, 256)
            : '',
        implicit: options.implicit === true,
        label: request.label ?? null,
        cwd: resolved,
        envBaseline,
        envBaselineId: preview.envBaselineId,
        configVersion: 1,
        createdAt: at,
        lastActivityAt: at,
        expiresAtMs: at + idleWindowMs,
        idleWindowMs,

        adapter,
        adapterRetirement: null,
        usageGeneration: generation,
        adapterConfigVersion: 1,
        rootsRegistered: false,
        scheduler: new SessionScheduler(
          {
            concurrent: this.limits.js.concurrentPerSession,
            queued: this.limits.js.queuedPerSession,
            queueTimeoutMs: this.limits.js.queueTimeoutDefaultMs,
          },
          () => performance.now(),
          this.options.diagnostics,
        ),
        fence: new SerialFence(),
        executions: new Map(),
        pendingAdmissions: new Set(),
        pendingCancellations: new Set(),
        managed: new ManagedOperationSet(this.options.admission, () => {
          this.scheduleClosedSessionSettlement(entry);
        }),
        // The open record has no session owner; its expectation must match the
        // persisted record exactly, including that null owner.
        openExpectation: this.expectation(
          decision.record,
          decision.record.owner,
        ),
        openStartToken: decision.startToken,
        openTerminal: false,
        // Local capacity is held from admission until observed cleanup, whether
        // or not a durable reservation key is configured.
        reservationHeld: true,
        cleanupPromise: undefined,
        cleanupComplete: false,
      };
      opened.entry = entry;
      this.sessions.set(sessionId, entry);
      return { ok: true, result: this.descriptor(entry) };
    } catch (error) {
      return this.unexpected(error, 'admission');
    } finally {
      release();
    }
  }

  private shuttingDown(): { ok: false; error: OperationError } {
    return this.failure(
      'INTERNAL',
      'admission',
      'The registry is shutting down; no session was created.',
      { retryable: true },
    );
  }

  /** Settle an admission revoked by shutdown: never create a kernel for it. */
  private async settleRevokedOpen(
    record: AdmissionRecord,
  ): Promise<SettlementOutcome> {
    const expectation = this.expectation(record, record.owner);
    const lookup: AdmissionCandidate['lookup'] =
      record.lookup.lookupKind === 'session'
        ? {
            lookupKind: 'session',
            session: withSessionHandle({
              ...record.lookup.session,
              state: 'closed',
              expiresAt: null,
              activeJobs: 0,
            }),
          }
        : { lookupKind: 'session', session: this.revokedPreview(record) };
    const lost = await this.options.admission.transition(expectation, {
      kind: 'lost',
      lookup,
    });
    if (lost.kind !== 'committed') return this.settlementFailure(lost);
    const resolved = await this.options.admission.transition(
      this.expectation(lost.record, record.owner),
      { kind: 'resolve', lookup },
    );
    return resolved.kind === 'committed'
      ? { kind: 'committed' }
      : this.settlementFailure(resolved);
  }

  private revokedPreview(record: AdmissionRecord): SessionDescriptor {
    const now = new Date(this.now()).toISOString();
    return withSessionHandle({
      hostId: this.options.hostId,
      brokerInstance: this.options.brokerInstance,
      sessionId: ('s-' + record.requestId.slice(-36)) as SessionId,
      generation: 0,
      label: null,
      cwd: this.options.runtime.readableRoots[0] ?? '',
      envBaselineId: 'env-revoked',
      configVersion: 0,
      state: 'closed',
      backend: this.backendDescriptor(),
      capabilities: this.capabilities,
      limits: this.limits,
      activeJobs: 0,
      usage: { rssBytes: null, cpuMs: null, openHandles: null },
      protocolVersion: this.limits.protocolVersion,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: null,
    });
  }

  async list(
    request: SessionListRequest = {},
  ): Promise<SessionResult<SessionPage>> {
    const now = this.now();
    this.refreshAll(now);
    const includingClosed = request.includeClosed === true;
    const callerKey =
      typeof request.clientKey === 'string' ? request.clientKey : '';
    const allClients = request.allClients === true;
    const visible = (entry: SessionEntry) =>
      allClients || entry.clientKey === '' || entry.clientKey === callerKey;
    const ids = [...this.sessions.keys()]
      .filter((id) => {
        const entry = this.sessions.get(id);
        return entry !== undefined && visible(entry);
      })
      .sort();
    const start =
      request.cursor === undefined
        ? 0
        : Math.max(0, ids.indexOf(request.cursor) + 1);
    const page: SessionDescriptor[] = [];
    let index = start;
    while (
      index < ids.length &&
      page.length < Math.min(PAGE_MAX, this.limits.records.paginationMax)
    ) {
      const entry = this.sessions.get(ids[index] as SessionId);
      index += 1;
      if (entry === undefined) {
        continue;
      }
      if (entry.state === 'closed' && !includingClosed) {
        continue;
      }
      page.push(
        allClients
          ? {
              ...this.descriptor(entry),
              owner: entry.clientKey === callerKey ? 'mine' : 'other',
            }
          : this.descriptor(entry),
      );
    }
    const nextCursor = index < ids.length ? (ids[index - 1] ?? null) : null;
    if (allClients) return { ok: true, result: { sessions: page, nextCursor } };
    // What other clients hold: counts only, never a handle. This is the
    // visibility L1/L4 asked for without a way to reach another session.
    let open = 0;
    let idle = 0;
    let reclaimable = 0;
    for (const entry of this.sessions.values()) {
      if (entry.clientKey === '' || entry.clientKey === callerKey) continue;
      if (entry.state !== 'open') continue;
      open += 1;
      if (this.descriptor(entry).activeJobs !== 0) continue;
      idle += 1;
      if (now - entry.lastActivityAt >= OPERATOR_IDLE_MS) reclaimable += 1;
    }
    return {
      ok: true,
      result: {
        sessions: page,
        nextCursor,
        otherClients: { open, idle, reclaimable },
      },
    };
  }

  async resume(handle: string): Promise<SessionResult<SessionDescriptor>> {
    const located = this.locate(handle);
    if (!located.ok) {
      return located;
    }
    const { entry, generation } = located.value;
    this.refresh(entry, this.now());
    if (entry.state === 'closed') {
      return this.failure(
        'SESSION_CLOSED',
        'admission',
        'The session is closed.',
        { hostId: this.options.hostId },
      );
    }
    if (entry.state === 'expired') {
      return this.failure(
        'SESSION_EXPIRED',
        'admission',
        'The session expired; memoized JavaScript state is not recreated.',
      );
    }
    // A handle that presents an older generation is a recovery read: it gets
    // the current descriptor instead of a stale-generation error.
    if (generation > entry.generation) {
      return this.failure(
        'SESSION_GENERATION_STALE',
        'admission',
        `The handle names generation ${generation}; the session is at ${entry.generation}.`,
      );
    }
    this.touch(entry, this.now());
    return { ok: true, result: this.descriptor(entry) };
  }

  async update(
    handle: string,
    patch: SessionUpdatePatch,
  ): Promise<SessionResult<SessionDescriptor>> {
    const located = this.locate(handle);
    if (!located.ok) {
      return located;
    }
    const { entry, generation } = located.value;
    const release = await entry.fence.acquire();
    try {
      const stateFailure = this.usable(entry, generation, 'admission');
      if (stateFailure !== null) {
        return stateFailure;
      }
      // The resolved selector precedes fresh semantic validation (API-01), so
      // a closed, expired or stale handle never reports FILE_NOT_FOUND.
      const resolvedCwd =
        patch.cwd === undefined ? undefined : this.resolveCwd(patch.cwd);
      if (patch.cwd !== undefined && resolvedCwd === null) {
        return this.failure(
          'FILE_NOT_FOUND',
          'admission',
          'cwd does not resolve to an existing directory.',
        );
      }
      if (resolvedCwd !== undefined && resolvedCwd !== null) {
        entry.cwd = resolvedCwd;
      }
      if (patch.envPatch !== undefined) {
        entry.envBaseline = this.snapshotEnv(patch.envPatch, entry.envBaseline);
        entry.envBaselineId = this.envBaselineId(entry.envBaseline);
      }
      entry.configVersion += 1;
      this.touch(entry, this.now());
      // The running heap keeps its own environment and imported modules. The
      // new snapshot is applied to the next kernel launch, never in place.
      if (this.canRetireIdleAdapter(entry)) void this.retireAdapter(entry);
      return { ok: true, result: this.descriptor(entry) };
    } finally {
      release();
    }
  }

  async reset(
    handle: string,
    signal?: AbortSignal,
  ): Promise<SessionResult<ResetResult>> {
    const located = this.locate(handle);
    if (!located.ok) {
      return located;
    }
    const { entry, generation } = located.value;
    const earlyFailure = this.usable(entry, generation, 'admission');
    if (earlyFailure !== null) return earlyFailure;
    if (signal?.aborted) return this.withdrawnBeforeStart();
    const deadline = performance.now() + this.limits.js.queueTimeoutDefaultMs;
    // Revoke immediately if a managed launch holds the fence at admission.
    const affectedOperations = this.revokeManaged(
      entry,
      generation,
      'SESSION_RESET',
    );
    let release = await entry.fence.acquire();
    while (entry.adapterRetirement !== null) {
      release();
      const waiting = await this.waitForAdapter(
        entry,
        generation,
        deadline,
        signal,
      );
      if (waiting !== null) return waiting;
      release = await entry.fence.acquire();
    }
    const settlements: Array<Promise<SettlementOutcome>> = [];
    try {
      const stateFailure = this.usable(entry, generation, 'admission');
      if (stateFailure !== null) {
        return stateFailure;
      }
      if (signal?.aborted) return this.withdrawnBeforeStart();
      // Invalidate the previous generation before any other body can dispatch.
      entry.adapterRetirement = 'resetting';
      entry.cleanupComplete = false;
      entry.generation += 1;
      const active = this.activeExecutions(entry);
      this.schedulerFailure(entry, 'SESSION_RESET');
      for (const execution of active) {
        settlements.push(
          this.settleExecutionRecord(entry, execution, 'lost', 'lost', true),
        );
      }
    } finally {
      release();
    }
    // The fence is released; awaiting the durable settlements does not hold it.
    await Promise.all(settlements);
    const cleanup = await this.resetAdapter(entry);
    this.touch(entry, this.now());
    const complete = cleanup.complete && this.managedCount(entry) === 0;
    return {
      ok: true,
      result: {
        session: this.descriptor(entry),
        affectedOperations,
        cleanup: {
          complete,
          pending: entry.managed.pending(),
          scope: null,
          // Certainty describes what completion proves; incomplete cleanup can
          // never be proved, whatever the adapter reported.
          certainty: complete ? cleanup.certainty : 'uncertain',
        },
      },
    };
  }

  async close(
    handle: string,
    options: { clientKey?: string; operator?: boolean } = {},
  ): Promise<SessionResult<SessionCloseResult>> {
    const located = this.locate(handle);
    if (!located.ok) {
      return located;
    }
    const { entry, generation } = located.value;
    const callerKey =
      typeof options.clientKey === 'string' ? options.clientKey : '';
    const foreign = entry.clientKey !== '' && entry.clientKey !== callerKey;
    // Another client's session is not closable without the operator flag, and
    // its existence is not confirmed: the answer is the unknown-handle one.
    if (foreign && options.operator !== true) return this.unknownHandle();
    const operatorClose = foreign;
    // An admitted launch can hold this fence until revocation. Only the
    // owner can revoke before the fence; foreign operator closes must first
    // prove idleness under it. revokeManaged fences the current generation.
    let cancelledOperations: OperationId[] = foreign
      ? []
      : this.revokeManaged(entry, generation, 'SESSION_CLOSED');
    const release = await entry.fence.acquire();
    const settlements: Array<Promise<SettlementOutcome>> = [];
    try {
      // Ownership and idleness are re-read under the lifecycle fence: a cell
      // admitted while close waited for the fence must not be destroyed.
      const stillForeign =
        entry.clientKey !== '' && entry.clientKey !== callerKey;
      if (stillForeign !== foreign) return this.unknownHandle();
      if (foreign) {
        const activity = this.now() - entry.lastActivityAt;
        const active = this.descriptor(entry).activeJobs;
        if (active > 0 || activity < OPERATOR_IDLE_MS)
          return this.failure(
            'REQUEST_CONFLICT',
            'close',
            active > 0
              ? 'That session belongs to another client and has active work, so an operator close is refused.'
              : `That session belongs to another client and was active ${Math.max(0, Math.round(activity / 1000))} s ago, so an operator close is refused.`,
            {
              retryable: true,
              ...(active === 0
                ? { retryAfterMs: OPERATOR_IDLE_MS - activity }
                : {}),
              nextStep:
                active === 0
                  ? 'Wait for the remaining quiet time in retryAfterMs, or ask the client that owns the session to close it.'
                  : `Wait for the work to finish and for ${Math.round(OPERATOR_IDLE_MS / 60_000)} minutes without activity, or ask the client that owns the session to close it.`,
            },
          );
      }
      if (this.isSessionClosed(entry)) {
        return this.failure(
          'SESSION_CLOSED',
          'close',
          'The session is closed.',
        );
      }
      if (foreign) {
        cancelledOperations = this.revokeManaged(
          entry,
          generation,
          'SESSION_CLOSED',
        );
      }
      if (entry.state === 'closed') {
        return this.failure(
          'SESSION_CLOSED',
          'close',
          'The session is closed.',
        );
      }
      // Generation is checked under the lifecycle fence before state changes,
      // so a lost reset reply cannot destroy recovered work.
      if (generation !== entry.generation) {
        return this.failure(
          'SESSION_GENERATION_STALE',
          'close',
          `The handle names generation ${generation}; the session is at ${entry.generation}.`,
        );
      }
      entry.state = 'closed';
      entry.expiresAtMs = null;
      entry.cleanupComplete = false;
      const active = this.activeExecutions(entry);
      this.schedulerFailure(entry, 'SESSION_CLOSED');
      for (const execution of active) {
        settlements.push(
          this.settleExecutionRecord(entry, execution, 'lost', 'lost', true),
        );
      }
    } finally {
      release();
    }
    await Promise.all(settlements);
    await this.settleControl(entry, () => entry.adapter.close());
    const openSettlement = await this.settleOpenRecord(entry);
    if (openSettlement.kind !== 'committed') {
      return {
        ok: false,
        error: {
          ...openSettlement.error,
          certainty: 'uncertain',
          nextStep:
            'The session record is retained; reconcile retries its release after cleanup.',
        },
      };
    }
    const complete = !entry.reservationHeld;
    return {
      ok: true,
      result: {
        sessionId: entry.sessionId,
        closedAt: new Date(this.now()).toISOString(),
        cancelledOperations,
        artifacts: [] as ArtifactReceipt[],
        ...(operatorClose ? { operator: true as const } : {}),
        cleanup: {
          complete,
          pending: entry.managed.pending(),
          scope: null,
          certainty: complete ? 'proved' : 'uncertain',
        },
      },
    };
  }

  /**
   * Retained identity must be resolved by the broker before requesting a fresh
   * lease. Hold this fence only through admission/dispatch; the lease itself
   * stays registered until durable resolution after native/sink cleanup.
   */
  captureManagedConfiguration(handle: string): SessionResult<ManagedCapture> {
    if (this.disposed) return this.shuttingDown();
    const located = this.locate(handle);
    if (!located.ok) return located;
    const { entry, generation } = located.value;
    const failure = this.usable(entry, generation, 'lookup');
    if (failure !== null) return failure;
    // One synchronous immutable observation; no lease, admission, capacity,
    // activity timestamp or lifecycle fence is changed by explanation.
    return {
      ok: true,
      result: freezeCapture({
        owner: this.ownerFor(entry),
        configVersion: entry.configVersion,
        cwd: entry.cwd,
        env: entry.envBaseline,
        limits: this.limits,
      }),
    };
  }

  async acquireManagedOperation(
    handle: string,
    operationId: string,
    requestId: string,
    resources: ManagedResources,
  ): Promise<SessionResult<ManagedOperationLease>> {
    if (this.disposed) return this.shuttingDown();
    const located = this.locate(handle);
    if (!located.ok) return located;
    const { entry, generation } = located.value;
    const release = await entry.fence.acquire();
    let transferred = false;
    try {
      if (this.disposed) return this.shuttingDown();
      const failure = this.usable(entry, generation, 'admission');
      if (failure !== null) return failure;
      const lease = entry.managed.reserve(
        operationId,
        requestId,
        freezeCapture({
          owner: this.ownerFor(entry),
          configVersion: entry.configVersion,
          cwd: entry.cwd,
          env: entry.envBaseline,
          limits: this.limits,
        }),
        resources,
        release,
      );
      transferred = true;
      this.touch(entry, this.now());
      return { ok: true, result: lease };
    } catch (error) {
      if (error instanceof OperationFailure)
        return { ok: false, error: error.detail };
      return this.unexpected(error, 'admission');
    } finally {
      if (!transferred) release();
    }
  }

  async acquireEndpoint(
    handle: string,
    endpointId: string,
    requestId: string,
    resources: ManagedResources,
  ): Promise<SessionResult<EndpointClaimHandle>> {
    if (this.disposed) return this.shuttingDown();
    const located = this.locate(handle);
    if (!located.ok) return located;
    const { entry, generation } = located.value;
    const release = await entry.fence.acquire();
    let transferred = false;
    try {
      if (this.disposed) return this.shuttingDown();
      const failure = this.usable(entry, generation, 'admission');
      if (failure !== null) return failure;
      const claim = entry.managed.reserveEndpoint(
        endpointId,
        requestId,
        freezeCapture({
          owner: this.ownerFor(entry),
          configVersion: entry.configVersion,
          cwd: entry.cwd,
          env: entry.envBaseline,
          limits: this.limits,
        }),
        resources,
        release,
      );
      transferred = true;
      this.touch(entry, this.now());
      return { ok: true, result: claim };
    } catch (error) {
      if (error instanceof OperationFailure)
        return { ok: false, error: error.detail };
      return this.unexpected(error, 'admission');
    } finally {
      if (!transferred) release();
    }
  }

  async acquireManagedListener(
    handle: string,
    listenerId: string,
    requestId: string,
    resources: ManagedResources,
  ): Promise<SessionResult<ListenerClaimHandle>> {
    if (this.disposed) return this.shuttingDown();
    const located = this.locate(handle);
    if (!located.ok) return located;
    const { entry, generation } = located.value;
    const release = await entry.fence.acquire();
    let transferred = false;
    try {
      if (this.disposed) return this.shuttingDown();
      const failure = this.usable(entry, generation, 'admission');
      if (failure !== null) return failure;
      const claim = entry.managed.reserveListener(
        listenerId,
        requestId,
        freezeCapture({
          owner: this.ownerFor(entry),
          configVersion: entry.configVersion,
          cwd: entry.cwd,
          env: entry.envBaseline,
          limits: this.limits,
        }),
        resources,
        release,
      );
      transferred = true;
      this.touch(entry, this.now());
      return { ok: true, result: claim };
    } catch (error) {
      if (error instanceof OperationFailure)
        return { ok: false, error: error.detail };
      return this.unexpected(error, 'admission');
    } finally {
      if (!transferred) release();
    }
  }

  async execute(
    handle: string,
    request: JsExecRequest,
    signal?: AbortSignal,
  ): Promise<SessionResult<JsResult>> {
    if (!isRequestId(request.requestId)) {
      return this.failure(
        'ARGUMENT_INVALID',
        'admission',
        'requestId must be a UUIDv7, or r1.<milliseconds>.<32 lowercase hex digits>.',
      );
    }
    if (typeof request.code !== 'string' || request.code.length === 0) {
      return this.failure(
        'ARGUMENT_INVALID',
        'admission',
        'code must be a non-empty string.',
      );
    }
    if (request.code.length > this.limits.js.sourceMaxChars) {
      return this.failure(
        'ARGUMENT_TOO_LONG',
        'admission',
        `code exceeds ${this.limits.js.sourceMaxChars} UTF-16 code units`,
        { dimension: 'js.sourceMaxChars' },
      );
    }
    const located = this.locate(handle);
    if (!located.ok) {
      return located;
    }
    const { entry, generation } = located.value;

    entry.pendingAdmissions.add(request.requestId);
    let prepared;
    try {
      prepared = await this.prepareExecution(
        entry,
        generation,
        request,
        signal,
      );
    } finally {
      entry.pendingAdmissions.delete(request.requestId);
    }
    if (prepared.kind === 'failed' || prepared.kind === 'immediate') {
      return prepared.result;
    }
    try {
      return await prepared.completion;
    } catch (error) {
      // The scheduler rejects queued work it withdraws or times out; the tool
      // envelope stays a result, never a thrown rejection.
      return error instanceof OperationFailure
        ? { ok: false, error: error.detail }
        : this.unexpected(error, 'queue');
    }
  }

  /** Observable snapshot; never waits on the lifecycle fence. */
  async status(
    handle: string,
    requestId: string,
  ): Promise<SessionResult<JsStatus>> {
    const located = this.locate(handle);
    if (!located.ok) {
      return located;
    }
    const { entry, generation } = located.value;
    this.refresh(entry, this.now());
    if (entry.state === 'closed') {
      return this.failure('SESSION_CLOSED', 'lookup', 'The session is closed.');
    }
    if (generation !== entry.generation) {
      return this.failure(
        'SESSION_GENERATION_STALE',
        'lookup',
        `The handle names generation ${generation}; the session is at ${entry.generation}.`,
      );
    }
    const execution = entry.executions.get(requestId);
    if (execution === undefined) {
      return this.failure(
        'OPERATION_UNKNOWN',
        'lookup',
        'No evaluation with that requestId is retained in this broker.',
        { requestId, hostId: this.options.hostId },
      );
    }
    return {
      ok: true,
      result: {
        requestId,
        executionId:
          execution.phase === 'queued' ? null : execution.executionId,
        sessionId: entry.sessionId,
        generation: entry.generation,
        phase: execution.phase,
        queuePosition:
          execution.phase === 'queued'
            ? entry.scheduler.position(requestId)
            : null,
        startedAt:
          execution.startedAt === null
            ? null
            : new Date(execution.startedAt).toISOString(),
        terminal: execution.terminal,
        outputByteCount: execution.outputByteCount,
        artifacts: [],
      },
    };
  }

  async cancel(
    handle: string,
    requestId: string,
  ): Promise<SessionResult<JsCancelResult>> {
    const located = this.locate(handle);
    if (!located.ok) {
      return located;
    }
    const { entry, generation } = located.value;
    this.refresh(entry, this.now());
    if (entry.state === 'closed') {
      return this.failure('SESSION_CLOSED', 'lookup', 'The session is closed.');
    }
    if (generation !== entry.generation) {
      return this.failure(
        'SESSION_GENERATION_STALE',
        'lookup',
        `The handle names generation ${generation}; the session is at ${entry.generation}.`,
      );
    }
    const execution = entry.executions.get(requestId);
    if (execution === undefined) {
      // An explicit js_cancel may arrive before this ID is admitted.
      if (entry.pendingAdmissions.has(requestId)) {
        entry.pendingCancellations.add(requestId);
        return {
          ok: true,
          result: {
            requestId,
            executionId: null,
            withdrawn: true,
            kernelReplaced: false,
            generation: entry.generation,
            affectedOperations: [],
          },
        };
      }
      return this.failure(
        'OPERATION_UNKNOWN',
        'lookup',
        'No evaluation with that requestId is retained in this broker.',
        { requestId },
      );
    }
    return this.cancelExecution(entry, execution);
  }

  private async cancelExecution(
    entry: SessionEntry,
    execution: ExecutionRecord,
  ): Promise<SessionResult<JsCancelResult>> {
    const { requestId } = execution;
    if (execution.phase === 'terminal') {
      return {
        ok: true,
        result: {
          requestId,
          executionId: execution.executionId,
          withdrawn: false,
          kernelReplaced: false,
          generation: entry.generation,
          affectedOperations: [],
        },
      };
    }
    if (execution.phase === 'queued') {
      const outcome = execution.withdraw?.() ?? 'unknown';
      if (outcome === 'withdrawn') {
        return {
          ok: true,
          result: {
            requestId,
            executionId: null,
            withdrawn: true,
            kernelReplaced: false,
            generation: entry.generation,
            affectedOperations: [],
          },
        };
      }
    }
    execution.cancelledByUser = true;
    const generationAtCancel = entry.generation;
    execution.controller?.abort();
    const replaced = await this.requestReplacement(
      entry,
      execution,
      generationAtCancel,
    );
    return {
      ok: true,
      result: {
        requestId,
        executionId: execution.executionId,
        withdrawn: false,
        kernelReplaced: replaced,
        generation: entry.generation,
        // A close or expiry that won the race is not a replacement to resume.
        ...(replaced && entry.state === 'open'
          ? { session: this.descriptor(entry).handle }
          : {}),
        affectedOperations: replaced ? [...execution.affectedOperations] : [],
      },
    };
  }

  /** Read-only descriptor for reply metadata; never touches idle activity. */
  /**
   * Whether admission durably holds an evaluation under this requestId that
   * this exact session generation owns, in any phase. False for an ID
   * owned by another session, null on lookup error.
   */
  async ownsRetainedEvaluation(
    requestId: string,
    handle: string,
  ): Promise<boolean | null> {
    // The handle must be one this broker accepts (host and broker included),
    // and the retained owner must be this host, broker, session and generation.
    const located = this.locate(handle);
    if (!located.ok) return false;
    const { entry, generation } = located.value;
    try {
      const record = await this.options.admission.lookup(requestId);
      return (
        record !== null &&
        record.kind === 'evaluation' &&
        record.owner !== null &&
        record.owner.hostId === this.options.hostId &&
        record.owner.brokerInstance === this.options.brokerInstance &&
        record.owner.sessionId === entry.sessionId &&
        record.owner.generation === generation
      );
    } catch {
      return null;
    }
  }

  /**
   * The current descriptor of an open session, applying any idle expiry that
   * is already due (as executing in it would) without extending its idle
   * lifetime. Null when the handle is unknown, foreign, closed or expired.
   */
  liveDescriptor(handle: string): SessionDescriptor | null {
    const located = this.locate(handle);
    if (!located.ok) return null;
    const { entry } = located.value;
    this.refresh(entry, this.now());
    return entry.state === 'open' ? this.descriptor(entry) : null;
  }

  describe(handle: string): SessionDescriptor | null {
    const parsed = parseSessionHandle(handle);
    if (parsed === null) {
      return null;
    }
    if (
      (parsed.hostId !== null && parsed.hostId !== this.options.hostId) ||
      (parsed.brokerInstance !== null &&
        parsed.brokerInstance !== this.options.brokerInstance)
    ) {
      return null;
    }
    const entry = this.sessions.get(parsed.sessionId);
    return entry === undefined ? null : this.descriptor(entry);
  }

  /**
   * Read-only descriptor for a captured operation owner. The exact generation
   * must still be current, so a reset operation never borrows the successor's
   * expiry; an absent, foreign or closed session yields null, while an expired
   * but retained session keeps its recorded expiry. No lease, activity touch or
   * live-state check is performed.
   */
  describeOwner(owner: Owner): SessionDescriptor | null {
    if (
      owner.hostId !== this.options.hostId ||
      owner.brokerInstance !== this.options.brokerInstance
    )
      return null;
    const entry = this.sessions.get(owner.sessionId);
    if (
      entry === undefined ||
      entry.state === 'closed' ||
      owner.generation !== entry.generation
    ) {
      return null;
    }
    return this.descriptor(entry);
  }

  /**
   * Current-generation fence for a handle-addressed execution or observation.
   * It reuses the structural locate path and compares the supplied generation
   * with the session's current one. It is deliberately pure: no lease,
   * activity touch or live-state `usable` check, so closed and expired sessions
   * still resolve their retained data at the current generation.
   */
  validateManagedHandle(handle: string): SessionResult<SessionDescriptor> {
    const located = this.locate(handle);
    if (!located.ok) {
      return { ok: false, error: located.error };
    }
    const { entry, generation } = located.value;
    if (generation !== entry.generation) {
      return this.failure(
        'SESSION_GENERATION_STALE',
        'admission',
        `The handle names generation ${generation}; the session is at ${entry.generation}.`,
      );
    }
    return { ok: true, result: this.descriptor(entry) };
  }

  /** Cached scalar observations only: no expiry, cleanup, kernel query or touch. */
  diagnosticSnapshot(
    selector: {
      readonly sessionId: string;
      readonly generation: number;
    } | null,
    rowLimit = 32,
  ): {
    total: number;
    rows: Array<{
      sessionId: string;
      generation: number;
      state: SessionState;
      activeJobs: number;
      queuedEvaluations: number;
      expiresAt: string | null;
    }>;
  } {
    if (!Number.isSafeInteger(rowLimit) || rowLimit < 0 || rowLimit > 32) {
      throw new RangeError(
        'Diagnostic session row bound must be an integer from 0 to 32.',
      );
    }
    const rows: ReturnType<SessionRegistry['diagnosticSnapshot']>['rows'] = [];
    let total = 0;
    for (const entry of this.sessions.values()) {
      if (
        selector !== null &&
        (entry.sessionId !== selector.sessionId ||
          entry.generation !== selector.generation)
      )
        continue;
      total += 1;
      if (rows.length === rowLimit) continue;
      const scheduler = entry.scheduler.snapshot();
      rows.push({
        sessionId: entry.sessionId,
        generation: entry.generation,
        state: entry.state,
        activeJobs:
          scheduler.queued.length +
          (scheduler.running === null ? 0 : 1) +
          this.managedCount(entry),
        queuedEvaluations: scheduler.queued.length,
        expiresAt:
          entry.expiresAtMs === null
            ? null
            : new Date(entry.expiresAtMs).toISOString(),
      });
    }
    return { total, rows };
  }

  /** Session capacity uses the actual lease ledger, including provisional holds. */
  diagnosticCapacity(
    selector: {
      readonly sessionId: string;
      readonly generation: number;
    } | null,
  ): Array<{ name: string; used: number; limit: number; scope: 'session' }> {
    if (selector === null) return [];
    const entry = this.sessions.get(selector.sessionId);
    if (entry === undefined || entry.generation !== selector.generation)
      return [];
    return entry.managed.diagnosticCapacity(this.limits);
  }

  /** Retry cleanup for sessions whose kernel ownership is still unresolved. */
  /** Retry every unresolved settlement; safe to call repeatedly. */
  async reconcile(): Promise<{ retiring: string[]; complete: boolean }> {
    const retiring: string[] = [];
    for (const entry of this.sessions.values()) {
      await this.advanceAdapterRetirement(entry);
      this.observeAdapterCleanup(entry);
      for (const execution of entry.executions.values()) {
        await this.resolveExecution(entry, execution);
      }
      if (entry.state === 'open') {
        if (entry.adapterRetirement !== null) retiring.push(entry.sessionId);
        continue;
      }
      if (entry.openExpectation !== null) {
        await this.settleOpenRecord(entry);
      }
      if (entry.reservationHeld) retiring.push(entry.sessionId);
    }
    return { retiring, complete: retiring.length === 0 };
  }

  /**
   * Close every session. Admission intake is revoked under the capacity fence
   * so an open cannot publish after the snapshot; kernel cleanup is awaited
   * outside that fence. Unresolved ownership is retained, never cleared.
   */
  async dispose(): Promise<void> {
    if (this.disposePromise !== undefined) {
      return await this.disposePromise;
    }
    this.disposed = true;
    for (const entry of this.sessions.values()) {
      this.revokeManaged(entry, entry.generation, 'SESSION_CLOSED');
    }
    this.disposePromise = (async () => {
      let entries: SessionEntry[] = [];
      const release = await this.capacityFence.acquire();
      try {
        entries = [...this.sessions.values()];
        for (const entry of entries) {
          this.schedulerFailure(entry, 'SESSION_CLOSED');
          entry.state = 'closed';
          entry.expiresAtMs = null;
        }
      } finally {
        release();
      }
      await Promise.all(
        entries.map(async (entry) => {
          await this.settleControl(entry, () => entry.adapter.close());
          await this.settleOpenRecord(entry);
        }),
      );
      this.results.clear();
      const releaseAfter = await this.capacityFence.acquire();
      try {
        for (const [sessionId, entry] of [...this.sessions]) {
          if (!entry.reservationHeld && this.cleanupBarrier(entry)) {
            this.sessions.delete(sessionId);
          }
        }
      } finally {
        releaseAfter();
      }
    })();
    await this.disposePromise;
  }

  /* ------------------------------------------------------------------ */
  /* Internals                                                           */
  /* ------------------------------------------------------------------ */

  private async prepareExecution(
    entry: SessionEntry,
    generation: number,
    request: JsExecRequest,
    signal?: AbortSignal,
  ): Promise<
    | { kind: 'failed'; result: SessionResult<never> }
    | { kind: 'immediate'; result: SessionResult<JsResult> }
    | { kind: 'scheduled'; completion: Promise<SessionResult<JsResult>> }
  > {
    const queueTimeout =
      request.queueTimeoutMs ?? this.limits.js.queueTimeoutDefaultMs;
    const deadline = performance.now() + queueTimeout;
    let release = await entry.fence.acquire();
    let remainingQueueMs = queueTimeout;
    while (entry.adapterRetirement !== null) {
      release();
      const waiting = await this.waitForAdapter(
        entry,
        generation,
        deadline,
        signal,
        request.requestId,
      );
      if (waiting !== null) return { kind: 'failed', result: waiting };
      release = await entry.fence.acquire();
      remainingQueueMs = Math.ceil(deadline - performance.now());
    }
    try {
      const stateFailure = this.usable(entry, generation, 'admission');
      if (stateFailure !== null) {
        return { kind: 'failed', result: stateFailure };
      }
      if (remainingQueueMs <= 0) {
        return {
          kind: 'failed',
          result: this.kernelCleanupTimeout(request.requestId),
        };
      }
      const admissionLock = this.lockFor(entry, request);
      const decision =
        await this.options.admission.admitOrResolve(admissionLock);
      if (decision.kind !== 'committed') {
        if (decision.kind === 'retained') {
          // An identical retry observes the running completion. The promise is
          // returned, never awaited here: the fence is still held. A
          // conflicting duplicate never reaches this branch.
          const inFlight = this.inFlightResult(entry, request.requestId);
          if (inFlight !== undefined) {
            return { kind: 'scheduled', completion: inFlight };
          }
        }
        return {
          kind: 'immediate',
          result: this.mapDecision(decision, 'admission'),
        };
      }
      // The dispatch token stays unused until the scheduler actually starts the
      // body; the durable record remains 'admitted' while queued.
      const expectation = this.expectation(
        decision.record,
        this.ownerFor(entry),
      );
      const executionId = randomUUID();
      let resolveSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      const execution: ExecutionRecord = {
        requestId: request.requestId,
        executionId,
        phase: 'queued',
        startedAt: null,
        finishedAt: null,
        terminal: null,
        outputByteCount: 0,
        controller: null,
        withdraw: null,
        expectation,
        startToken: decision.startToken,
        dispatched: false,
        cancelledByUser: false,
        managerGeneration: entry.adapter.getGeneration(),
        requiresCleanupBarrier: false,
        terminalCommitted: false,
        resolved: false,
        durableLookup: null,
        completion: undefined,
        settled,
        resolveSettled,
        settlement: undefined,
        replacement: undefined,
        affectedOperations: [],
        operations: [],
      };
      entry.executions.set(request.requestId, execution);
      this.touch(entry, this.now());

      const explicitlyCancelled = entry.pendingCancellations.delete(
        request.requestId,
      );
      if (explicitlyCancelled || signal?.aborted) {
        // Withdrawn before dispatch: the record is admitted, so it settles as
        // lost and never claims an execution.
        const outcome = await this.settleExecutionRecord(
          entry,
          execution,
          'lost',
          'cancelled',
        );
        return {
          kind: 'immediate',
          result: this.finishEnvelope(
            undefined,
            outcome,
            this.withdrawnBeforeStart(request.requestId).error,
          ),
        };
      }

      let scheduled;
      try {
        scheduled = entry.scheduler.enqueue(
          request.requestId,
          () => this.runBody(entry, execution, request, generation),
          remainingQueueMs,
          { sessionId: entry.sessionId, generation },
        );
      } catch (error) {
        entry.executions.delete(request.requestId);
        if (error instanceof OperationFailure) {
          await this.settleExecutionRecord(entry, execution, 'lost', 'lost');
          return {
            kind: 'immediate',
            result: this.finishEnvelope(
              undefined,
              { kind: 'committed' },
              error.detail,
            ),
          };
        }
        throw error;
      }
      execution.withdraw = scheduled.cancel;
      this.trimExecutions(entry);
      const abortOwnedExecution = () => {
        if (
          entry.generation === generation &&
          entry.executions.get(request.requestId) === execution
        ) {
          void this.cancelExecution(entry, execution).catch(() => undefined);
        }
      };
      signal?.addEventListener('abort', abortOwnedExecution, { once: true });
      if (signal?.aborted) abortOwnedExecution();
      const completion = scheduled.promise
        .then(
          (result) => this.attachSettlement(result, execution, entry),
          async (error: unknown) => {
            // A queued body that never dispatched does not need the kernel
            // cleanup barrier; only an interrupted running body does.
            const settled = await this.settleExecutionRecord(
              entry,
              execution,
              'lost',
              'lost',
              execution.dispatched,
            );
            if (settled.kind !== 'committed') {
              throw new OperationFailure({
                ...settled.error,
                certainty: 'uncertain',
                requestId: execution.requestId,
              });
            }
            throw error;
          },
        )
        .finally(() =>
          signal?.removeEventListener('abort', abortOwnedExecution),
        );
      execution.completion = completion;
      return { kind: 'scheduled', completion };
    } finally {
      release();
    }
  }

  private async runBody(
    entry: SessionEntry,
    execution: ExecutionRecord,
    request: JsExecRequest,
    generation: number,
  ): Promise<SessionResult<JsResult>> {
    if (entry.generation !== generation || entry.state !== 'open') {
      this.markSettled(entry, execution, 'lost');
      return this.failure(
        'SESSION_RESET',
        'running',
        'The evaluation was invalidated before it started.',
        { requestId: execution.requestId },
      );
    }
    const roots = await this.ensureModuleRoots(entry);
    if (roots !== null) {
      this.markSettled(entry, execution, 'failed', roots.error);
      return roots;
    }
    if (execution.cancelledByUser) {
      this.markSettled(entry, execution, 'lost');
      return this.withdrawnBeforeStart(execution.requestId);
    }
    const controller = new AbortController();
    // Separate from every per-call dispatch signal: cell-lifetime operations
    // are cancelled once the originating evaluation ends, however it ends.
    const completion = new AbortController();
    execution.controller = controller;
    execution.phase = 'running';
    execution.startedAt = this.now();
    execution.managerGeneration = entry.adapter.getGeneration();
    let outcome: NodeReplExecOutcome | null = null;
    let failure: OperationError | null = null;
    try {
      // Recheck at the actual dispatch boundary: the fence is long gone.
      if (entry.generation !== generation || entry.state !== 'open') {
        throw new OperationFailure(
          operationError(
            'SESSION_RESET',
            'running',
            'The evaluation was invalidated before dispatch.',
            { requestId: execution.requestId },
          ),
        );
      }
      if (entry.openStartToken !== null) {
        await this.recordSessionDispatch(entry, generation);
      }
      // The evaluation token is consumed only at real dispatch, after the
      // revocation/generation recheck. Until here the durable record is
      // 'admitted' and no execution has happened.
      if (!execution.dispatched) {
        const token = execution.startToken;
        const expectation = execution.expectation;
        if (token === null || expectation === null) {
          throw new OperationFailure(
            operationError(
              'INTERNAL',
              'admission',
              'Dispatch metadata was lost before the body started.',
              { requestId: execution.requestId },
            ),
          );
        }
        const dispatched = await this.options.admission.transition(
          expectation,
          {
            kind: 'dispatch',
            startToken: token,
            lookup: this.evaluationLookup(entry, execution, null),
          },
        );
        if (dispatched.kind !== 'committed') {
          const settled = await this.settleExecutionRecord(
            entry,
            execution,
            'lost',
            'lost',
          );
          const error =
            dispatched.kind === 'uncertain'
              ? dispatched.error
              : operationError(
                  'INTERNAL',
                  'admission',
                  'The durable dispatch was not committed, so the body did not run.',
                  { requestId: execution.requestId },
                );
          return this.finishEnvelope(undefined, settled, error);
        }
        execution.expectation = this.expectation(
          dispatched.record,
          this.ownerFor(entry),
        );
        execution.dispatched = true;
        execution.startToken = null;
      }
      if (
        entry.generation !== generation ||
        entry.state !== 'open' ||
        controller.signal.aborted
      ) {
        throw new OperationFailure(
          operationError(
            'SESSION_RESET',
            'running',
            'The evaluation was revoked before launch.',
          ),
        );
      }
      const managedIo = this.options.runtime.managedIo?.({
        session: sessionHandle(
          entry.sessionId,
          generation,
          this.ownerFor(entry),
        ),
        isActive: () =>
          entry.generation === generation &&
          entry.state === 'open' &&
          execution.controller === controller &&
          !controller.signal.aborted,
        completion: completion.signal,
        onOperation: (operation) => {
          if (
            !execution.operations.some(
              (prior) => prior.operationId === operation.operationId,
            )
          )
            execution.operations.push(operation);
        },
      });
      entry.usageGeneration = generation;
      outcome = await entry.adapter.start({
        code: request.code,
        timeoutMs: this.clampTimeout(request.timeoutMs),
        maxTimeoutMs: this.limits.js.maxTimeoutMs,
        signal: controller.signal,
        ...(managedIo === undefined ? {} : { managedIo }),
      }).completion;
    } catch (error) {
      failure =
        error instanceof OperationFailure
          ? error.detail
          : this.unexpected(error, 'running').error;
    } finally {
      completion.abort();
      execution.controller = null;
    }

    const replaced = entry.generation !== generation || entry.state !== 'open';
    const managerReplaced =
      !replaced && outcome !== null && outcome.stats.kernelReplaced;
    if (managerReplaced) {
      // The manager revoked the kernel during this body; attribute it once.
      execution.affectedOperations = this.revokeManaged(
        entry,
        entry.generation,
        'SESSION_RESET',
      );
      entry.generation += 1;
      entry.adapterRetirement = 'reset';
      this.schedulerFailure(entry, 'SESSION_RESET');
    }
    if (replaced || managerReplaced) {
      this.markSettled(entry, execution, 'lost');
      return this.failure(
        'SESSION_RESET',
        'running',
        'The evaluation was interrupted by a reset or kernel replacement.',
        { requestId: execution.requestId },
      );
    }
    if (failure !== null) {
      this.markSettled(
        entry,
        execution,
        failure.code === 'DEADLINE_EXPIRED' ? 'timed_out' : 'failed',
        failure,
      );
      return { ok: false, error: failure };
    }
    const settled = outcome as NodeReplExecOutcome;
    const terminal = this.terminalFor(settled);
    const result: JsResult = {
      requestId: execution.requestId,
      executionId: execution.executionId,
      sessionId: entry.sessionId,
      generation: entry.generation,
      terminal,
      text: this.renderOutcomeText(settled),
      images: settled.events
        .filter((event) => event.type === 'image')
        .map((event) => {
          const image = event as { mimeType: string; data: string };
          return { mimeType: image.mimeType, data: image.data };
        }),
      artifacts: this.operationArtifacts(entry, execution),
      operations: [...execution.operations],
      truncated: settled.rawTextTruncated,
      durationMs: settled.stats.durationMs,
      stdoutBytes: settled.stats.rawTextBytes - settled.stats.stderrBytes,
      stderrBytes: settled.stats.stderrBytes,
    };
    execution.outputByteCount = settled.stats.rawTextBytes;
    this.markSettled(
      entry,
      execution,
      terminal,
      terminal === 'failed' ? this.outcomeFailure(settled) : null,
    );
    this.touch(entry, this.now());
    return { ok: true, result };
  }

  private operationArtifacts(
    entry: SessionEntry,
    execution: ExecutionRecord,
  ): ArtifactReceipt[] {
    const read = this.options.runtime.operationArtifacts;
    if (read === undefined || execution.operations.length === 0) return [];
    const handle = sessionHandle(entry.sessionId, entry.generation, {
      hostId: this.options.hostId,
      brokerInstance: this.options.brokerInstance,
    });
    const artifacts: ArtifactReceipt[] = [];
    for (const operation of execution.operations) {
      try {
        artifacts.push(...read(handle, operation.operationId));
      } catch {
        // A record this host cannot read contributes no receipt.
      }
    }
    return artifacts;
  }

  private attachSettlement(
    result: SessionResult<JsResult>,
    execution: ExecutionRecord,
    entry: SessionEntry,
  ): Promise<SessionResult<JsResult>> {
    const terminal = this.terminalOf(result, execution);
    const interrupted = !result.ok && result.error.code === 'SESSION_RESET';
    return this.settleExecutionRecord(
      entry,
      execution,
      'terminal',
      terminal,
      interrupted,
    ).then((outcome) => {
      if (outcome.kind === 'committed') {
        if (result.ok) {
          this.remember(execution.requestId, result);
        }
        return result;
      }
      return {
        ok: false,
        error: {
          ...outcome.error,
          certainty: 'uncertain',
          requestId: execution.requestId,
          nextStep:
            'The work has one durable record; retry the same requestId to resolve it.',
        },
      };
    });
  }

  /**
   * Human-visible text for one outcome. Legacy behaviour prepends a bounded
   * status notice for non-ok results so a thrown Error is never silent in the
   * visible output; successful text and image bytes are never duplicated.
   */
  private renderOutcomeText(outcome: NodeReplExecOutcome): string {
    const texts = outcome.events.filter(
      (event): event is NodeReplTextEvent => event.type === 'text',
    );
    // Every delivery fact is merged into outcome.advisory, including those whose
    // text was dropped. When any is missing, one aggregate summary replaces the
    // surviving advisory lines so no fact is hidden or repeated.
    const advisory = outcome.advisory;
    const survivingAdvisories = texts.reduce(
      (count, event) => count + (event.advisory?.count ?? 0),
      0,
    );
    const summarize =
      advisory !== undefined &&
      (survivingAdvisories !== advisory.count || outcome.rawTextTruncated);
    let body = (summarize ? texts.filter((event) => !event.advisory) : texts)
      .map((event) => event.text)
      .join('');
    if (summarize) {
      const rest =
        advisory.count > advisory.items.length
          ? `; and ${advisory.count - advisory.items.length} more`
          : '';
      const notice = `Sent but not confirmed: ${advisory.items.join('; ')}${rest}. Observe before retrying.`;
      body = body.length === 0 ? notice : `${notice}\n${body}`;
    }
    if (outcome.status === 'ok') {
      return body;
    }
    const error = outcome.error ?? {
      name: 'Error',
      message: `node_repl execution ${outcome.status}`,
    };
    let notice = `[node_repl ${outcome.status}] ${this.cap(error.name, 1024)}: ${this.cap(error.message, 8192)}`;
    if (error.code !== undefined) {
      notice += `\nCode: ${this.cap(error.code, 256)}`;
    }
    if (error.details !== undefined) {
      notice += `\nDetails: ${this.cap(error.details, 4096)}`;
    }
    if (outcome.status === 'error' && error.stack !== undefined) {
      notice += `\n${this.cap(error.stack, 2048)}`;
    }
    return body.length === 0 ? notice : `${notice}\n${body}`;
  }

  private cap(value: string, max: number): string {
    return value.length <= max ? value : `${value.slice(0, max)}…`;
  }

  private terminalFor(outcome: NodeReplExecOutcome): TerminalState {
    switch (outcome.status) {
      case 'ok':
        return 'succeeded';
      case 'timeout':
        return 'timed_out';
      case 'cancelled':
        return 'cancelled';
      case 'crashed':
        return 'lost';
      default:
        return 'failed';
    }
  }

  private terminalOf(
    result: SessionResult<JsResult>,
    execution: ExecutionRecord,
  ): TerminalState {
    if (execution.terminal !== null) {
      return execution.terminal;
    }
    if (result.ok) {
      return result.result.terminal;
    }
    return result.error.code === 'SESSION_RESET' ? 'lost' : 'failed';
  }

  private async settleExecutionRecord(
    entry: SessionEntry,
    execution: ExecutionRecord,
    mode: 'terminal' | 'lost',
    terminal: TerminalState,
    requiresCleanupBarrier = false,
  ): Promise<SettlementOutcome> {
    if (execution.settlement !== undefined) {
      execution.requiresCleanupBarrier ||= requiresCleanupBarrier;
      const known = await execution.settlement;
      if (known.kind === 'committed') {
        return await this.resolveExecution(entry, execution);
      }
      return known;
    }
    this.markSettled(entry, execution, terminal);
    execution.requiresCleanupBarrier ||= requiresCleanupBarrier;
    execution.settlement = (async (): Promise<SettlementOutcome> => {
      const expectation = execution.expectation;
      if (expectation === null) {
        return { kind: 'committed' };
      }
      const lookup = this.evaluationLookup(entry, execution, terminal);
      execution.durableLookup = lookup;
      if (!execution.terminalCommitted) {
        // Queued work never dispatched is settled from 'admitted', so it never
        // claims an execution. Only a dispatched body reports terminal.
        const event =
          execution.dispatched && mode === 'terminal' ? 'terminal' : 'lost';
        const transitioned = await this.options.admission.transition(
          expectation,
          { kind: event, lookup },
        );
        if (transitioned.kind !== 'committed') {
          return this.settlementFailure(transitioned);
        }
        execution.expectation = this.expectation(
          transitioned.record,
          expectation.owner ?? this.ownerFor(entry),
        );
        execution.terminalCommitted = true;
      }
      return await this.resolveExecution(entry, execution);
    })();
    return execution.settlement;
  }

  /**
   * Release the durable reservation only after the lifecycle anchor is
   * satisfied. A forced reset or close waits for observed kernel cleanup; an
   * ordinary completion releases immediately.
   */
  private async resolveExecution(
    entry: SessionEntry,
    execution: ExecutionRecord,
  ): Promise<SettlementOutcome> {
    if (execution.resolved || !execution.terminalCommitted) {
      return { kind: 'committed' };
    }
    if (execution.requiresCleanupBarrier && !this.cleanupBarrier(entry)) {
      return { kind: 'committed' };
    }
    const expectation = execution.expectation;
    const lookup = execution.durableLookup;
    if (expectation === null || lookup === null) {
      return { kind: 'committed' };
    }
    const resolved = await this.options.admission.transition(expectation, {
      kind: 'resolve',
      lookup,
    });
    if (resolved.kind !== 'committed') {
      return this.settlementFailure(resolved);
    }
    execution.resolved = true;
    return { kind: 'committed' };
  }

  /** Evaluation lookup metadata frozen at settlement time. */
  private evaluationLookup(
    entry: SessionEntry,
    execution: ExecutionRecord,
    terminal: TerminalState | null,
  ): AdmissionCandidate['lookup'] {
    const owner = execution.expectation?.owner ?? this.ownerFor(entry);
    return {
      lookupKind: 'evaluation',
      evaluation: {
        requestId: execution.requestId,
        executionId: execution.executionId,
        sessionId: owner.sessionId,
        generation: owner.generation,
        phase: terminal === null ? 'running' : 'terminal',
        queuePosition: null,
        startedAt:
          execution.startedAt === null
            ? null
            : new Date(execution.startedAt).toISOString(),
        terminal,
        outputByteCount: execution.outputByteCount,
        artifacts: [],
      },
    };
  }

  private settlementFailure(
    decision: Exclude<TransitionDecision, { kind: 'committed' }>,
  ): SettlementOutcome {
    if (decision.kind === 'uncertain') {
      return { kind: 'uncertain', error: decision.error };
    }
    return { kind: 'rejected', error: decision.error };
  }

  private async recordSessionDispatch(
    entry: SessionEntry,
    generation: number,
  ): Promise<void> {
    const release = await entry.fence.acquire();
    try {
      if (entry.generation !== generation || entry.state !== 'open') {
        throw new OperationFailure(
          operationError(
            'SESSION_RESET',
            'running',
            'The session was revoked before launch.',
          ),
        );
      }
      const startToken = entry.openStartToken;
      if (startToken === null) return;
      const expectation = entry.openExpectation;
      if (expectation === null) {
        throw new OperationFailure(
          operationError(
            'INTERNAL',
            'admission',
            'Session dispatch metadata is missing.',
          ),
        );
      }
      const dispatched = await this.options.admission.transition(expectation, {
        kind: 'dispatch',
        startToken,
        lookup: { lookupKind: 'session', session: this.descriptor(entry) },
        ...(this.options.runtime.captureKernel === undefined
          ? {}
          : { trackSessionKernels: true }),
      });
      if (dispatched.kind !== 'committed')
        throw new OperationFailure(dispatched.error);
      entry.openExpectation = this.expectation(
        dispatched.record,
        expectation.owner,
      );
      entry.openStartToken = null;
    } finally {
      release();
    }
  }

  private async recordKernel(entry: SessionEntry, pid: number): Promise<void> {
    const release = await entry.fence.acquire();
    try {
      const expectation = entry.openExpectation;
      if (
        entry.state !== 'open' ||
        entry.adapterRetirement !== null ||
        entry.openStartToken !== null ||
        expectation === null
      ) {
        throw new Error(
          'The session was revoked before kernel initialization.',
        );
      }
      const recorded = await this.options.admission.transition(expectation, {
        kind: 'session-kernel',
        lookup: { lookupKind: 'session', session: this.descriptor(entry) },
        identity: this.options.runtime.captureKernel!(pid),
      });
      if (recorded.kind !== 'committed')
        throw new OperationFailure(recorded.error);
      entry.openExpectation = this.expectation(
        recorded.record,
        expectation.owner,
      );
    } finally {
      release();
    }
  }

  private async settleOpenRecord(
    entry: SessionEntry,
    refreshCleanup = false,
  ): Promise<SettlementOutcome> {
    const release = await entry.fence.acquire();
    try {
      if (refreshCleanup) {
        this.observeAdapterCleanup(entry);
        if (this.cleanupBarrier(entry)) {
          for (const execution of entry.executions.values()) {
            const outcome = await this.resolveExecution(entry, execution);
            if (outcome.kind !== 'committed') return outcome;
          }
        }
      }
      return await this.commitSessionSettlement(entry);
    } finally {
      release();
    }
  }

  private async commitSessionSettlement(
    entry: SessionEntry,
  ): Promise<SettlementOutcome> {
    let expectation = entry.openExpectation;
    if (expectation === null) {
      return { kind: 'committed' };
    }
    const lookup: AdmissionCandidate['lookup'] = {
      lookupKind: 'session',
      session: this.descriptor(entry),
    };
    if (entry.openTerminal !== true) {
      const transitioned = await this.options.admission.transition(
        expectation,
        {
          kind: 'terminal',
          lookup,
          ...(entry.state === 'closed' && this.cleanupBarrier(entry)
            ? { sessionCleanupProved: true }
            : {}),
        },
      );
      if (transitioned.kind !== 'committed') {
        return this.settlementFailure(transitioned);
      }
      expectation = this.expectation(transitioned.record, expectation.owner);
      entry.openExpectation = expectation;
      entry.openTerminal = true;
    }
    if (!this.cleanupBarrier(entry)) {
      return { kind: 'committed' };
    }
    const resolved = await this.options.admission.transition(expectation, {
      kind: 'resolve',
      lookup,
    });
    if (resolved.kind !== 'committed') {
      return this.settlementFailure(resolved);
    }
    entry.openExpectation = null;
    entry.openTerminal = false;
    entry.reservationHeld = false;
    return { kind: 'committed' };
  }

  private cleanupBarrier(entry: SessionEntry): boolean {
    return (
      entry.cleanupComplete &&
      !this.evaluationReserved(entry) &&
      this.managedCount(entry) === 0
    );
  }

  private async requestReplacement(
    entry: SessionEntry,
    execution: ExecutionRecord,
    generationAtCancel: number,
  ): Promise<boolean> {
    const release = await entry.fence.acquire();
    let intent = execution.replacement;
    if (intent === undefined) {
      // If the manager already revoked the kernel for this cancellation, the
      // public generation moved and no second increment is allowed.
      intent =
        entry.generation === generationAtCancel
          ? this.replaceOnce(entry, execution, generationAtCancel)
          : Promise.resolve(true);
      execution.replacement = intent;
    }
    release();
    // The replacement runs outside the fence; waiting never holds it.
    return await intent;
  }

  private async replaceOnce(
    entry: SessionEntry,
    execution: ExecutionRecord,
    generationAtCancel: number,
  ): Promise<boolean> {
    const graceMs = this.limits.cancellation.gracefulMs;
    await Promise.race([
      execution.settled,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(1, graceMs));
        timer.unref?.();
      }),
    ]);
    // The intent was decided under the fence but acts outside it; a concurrent
    // reset or manager replacement has already incremented once.
    if (entry.generation !== generationAtCancel || entry.state !== 'open') {
      return true;
    }
    const observed = entry.adapter.getGeneration();
    if (execution.phase !== 'running') {
      if (observed === execution.managerGeneration) {
        return false;
      }
      // The manager already revoked the kernel for this cancellation.
      execution.affectedOperations = this.revokeManaged(
        entry,
        entry.generation,
        'SESSION_RESET',
      );
      entry.generation += 1;
      entry.adapterRetirement = 'reset';
      await this.advanceAdapterRetirement(entry);
      return true;
    }
    execution.affectedOperations = this.revokeManaged(
      entry,
      entry.generation,
      'SESSION_RESET',
    );
    entry.adapterRetirement = 'resetting';
    entry.cleanupComplete = false;
    entry.generation += 1;
    this.schedulerFailure(entry, 'SESSION_RESET');
    await this.resetAdapter(entry);
    this.touch(entry, this.now());
    return true;
  }

  private schedulerFailure(entry: SessionEntry, code: ErrorCode): void {
    const failure = new OperationFailure(
      operationError(
        code,
        'queue',
        `The session stopped queued work (${code}).`,
      ),
    );
    entry.scheduler.failQueued(failure);
    for (const execution of entry.executions.values()) {
      if (execution.phase === 'queued') {
        void this.settleExecutionRecord(entry, execution, 'lost', 'lost');
      }
      execution.controller?.abort();
    }
  }

  private activeExecutions(entry: SessionEntry): ExecutionRecord[] {
    return [...entry.executions.values()].filter(
      (execution) => execution.phase !== 'terminal',
    );
  }

  private markSettled(
    entry: SessionEntry,
    execution: ExecutionRecord,
    terminal: TerminalState,
    failure?: OperationError | null,
  ): void {
    if (execution.phase === 'terminal') {
      return;
    }
    execution.phase = 'terminal';
    execution.terminal = terminal;
    execution.finishedAt = this.now();
    execution.resolveSettled();
    if (terminal === 'failed' && failure !== undefined && failure !== null) {
      this.reportEvaluationFailure(entry, execution, failure);
    }
  }

  /**
   * Observe one evaluation/kernel failure at its first terminal mutation. The
   * observer sees bounded scalar fields only and its own failure is ignored.
   */
  private reportEvaluationFailure(
    entry: SessionEntry,
    execution: ExecutionRecord,
    failure: OperationError,
  ): void {
    const observer = this.options.diagnostics;
    if (observer === undefined) {
      return;
    }
    const code: ErrorCode = ERROR_CODE_SET.has(failure.code)
      ? failure.code
      : 'INTERNAL';
    try {
      observer.error({
        code,
        phase: 'running',
        at: new Date(this.now()).toISOString(),
        requestId: execution.requestId,
        owner: { sessionId: entry.sessionId, generation: entry.generation },
        ...(failure.certainty === undefined
          ? {}
          : { certainty: failure.certainty }),
      });
    } catch {
      /* Observation must never affect the evaluation lifecycle. */
    }
  }

  private outcomeFailure(outcome: NodeReplExecOutcome): OperationError {
    const candidate = outcome.error?.code;
    const code: ErrorCode =
      typeof candidate === 'string' && ERROR_CODE_SET.has(candidate)
        ? (candidate as ErrorCode)
        : 'INTERNAL';
    return operationError(
      code,
      'running',
      'The evaluation ended with a failure outcome.',
    );
  }

  private locate(
    handle: string,
  ):
    | { ok: true; value: { entry: SessionEntry; generation: number } }
    | { ok: false; error: OperationError } {
    const parsed = parseSessionHandle(handle);
    if (parsed === null) {
      return this.failure(
        'ARGUMENT_INVALID',
        'admission',
        'That value is not a session handle. Call session_list and copy the handle of the session you want. For your default session, look for the label default.',
      );
    }
    if (
      (parsed.hostId !== null && parsed.hostId !== this.options.hostId) ||
      (parsed.brokerInstance !== null &&
        parsed.brokerInstance !== this.options.brokerInstance)
    ) {
      return this.failure(
        'SESSION_WRONG_BROKER',
        'admission',
        'The handle belongs to another host or broker instance.',
        {
          hostId: this.options.hostId,
          nextStep:
            'The server restarted or you are talking to a different host, so that session is gone. On js or js_reset, omit the session to use the default session; any other tool needs a handle from session_open.',
        },
      );
    }
    const entry = this.sessions.get(parsed.sessionId);
    if (entry === undefined) {
      return this.failure(
        'SESSION_UNKNOWN',
        'admission',
        'Unknown session handle.',
        {
          hostId: this.options.hostId,
          nextStep:
            'On js or js_reset, omit the session to use the default session; otherwise call session_list and reuse a live handle, or session_open for a new one.',
        },
      );
    }
    return { ok: true, value: { entry, generation: parsed.generation } };
  }

  /**
   * The broker closing an implicit session whose transport ended. It checks the
   * recorded implicit owner and then runs the ordinary close with the stored
   * key: no operator override, and no MCP handler can reach this path.
   */
  closeImplicit(
    handle: string,
    clientKey: string,
  ): Promise<SessionResult<SessionCloseResult>> | null {
    const located = this.locate(handle);
    if (!located.ok) return null;
    const entry = located.value.entry;
    if (!entry.implicit || entry.clientKey !== clientKey) {
      console.warn(
        '[node-repl] Skipped transport cleanup: implicit session ownership did not match.',
      );
      return null;
    }
    return this.close(handle, { clientKey: entry.clientKey });
  }

  /**
   * A handle that parses and names no session. The owner gate swaps a foreign
   * handle for one of these so every tool answers the way it answers an
   * unknown handle, in its own words, after its own argument checks.
   */
  absentHandle(): string {
    return sessionHandle(`s-${randomUUID()}` as SessionId, 1, {
      hostId: this.options.hostId,
      brokerInstance: this.options.brokerInstance,
    });
  }

  /**
   * The failure an unknown handle gets, returned for a handle another client
   * owns as well: a caller must not be able to tell the two apart.
   */
  unknownHandle(): { ok: false; error: OperationError } {
    return this.failure(
      'SESSION_UNKNOWN',
      'admission',
      'Unknown session handle.',
      {
        hostId: this.options.hostId,
        nextStep:
          'On js or js_reset, omit the session to use the default session; otherwise call session_list and reuse a live handle, or session_open for a new one.',
      },
    );
  }

  /**
   * May a caller carrying this client tag use that handle? A session tagged
   * with '' belongs to the unstamped single-client case and stays visible to
   * every caller, which keeps one-client use unchanged. Unknown or unparsable
   * handles are locate()'s business, so they pass here and fail there.
   */
  handleVisibleTo(handle: string, clientKey: string): boolean {
    const parsed = parseSessionHandle(handle);
    if (parsed === null) return true;
    // A handle for another host or broker is not a foreign session: leave it to
    // locate(), which answers SESSION_WRONG_BROKER for known and unknown ids
    // alike.
    if (
      (parsed.hostId !== null && parsed.hostId !== this.options.hostId) ||
      (parsed.brokerInstance !== null &&
        parsed.brokerInstance !== this.options.brokerInstance)
    )
      return true;
    const entry = this.sessions.get(parsed.sessionId);
    if (entry === undefined) return true;
    return entry.clientKey === '' || entry.clientKey === clientKey;
  }

  /**
   * May a caller carrying this tag see a record that names that session id?
   * An unknown session is not visible: a lookup answers unknown-or-expired.
   */
  sessionIdVisibleTo(sessionId: string, clientKey: string): boolean {
    const entry = this.sessions.get(sessionId as SessionId);
    // A session this broker no longer knows cannot be proved to belong to the
    // caller, so its record is visible only to the unstamped single-client case.
    // A live session is visible to its own tag, and the shared empty tag stays
    // visible to everyone, as sessions are.
    if (entry === undefined) return clientKey === '';
    return entry.clientKey === '' || entry.clientKey === clientKey;
  }

  /**
   * The tag recorded for a session id, or null when no such session exists.
   * Artifacts use it to read the producing session's owner at capture time.
   */
  sessionTag(sessionId: string): string | null {
    const entry = this.sessions.get(sessionId as SessionId);
    return entry === undefined ? null : entry.clientKey;
  }

  /** Latest activity and live work for an artifact's producing session. */
  artifactSessionActivity(
    sessionId: string,
  ): { lastActivityAt: number; hasActiveWork: boolean } | null {
    const entry = this.sessions.get(sessionId as SessionId);
    if (entry === undefined) return null;
    return {
      lastActivityAt: entry.lastActivityAt,
      hasActiveWork: this.descriptor(entry).activeJobs > 0,
    };
  }

  /** The same rule reached through a recorded owner, for artifacts and lookups. */
  ownerVisibleTo(
    owner: { sessionId: string } | null | undefined,
    clientKey: string,
  ): boolean {
    if (owner === null || owner === undefined) return true;
    const entry = this.sessions.get(owner.sessionId as SessionId);
    if (entry === undefined) return true;
    return entry.clientKey === '' || entry.clientKey === clientKey;
  }

  /**
   * True when a caller carrying this tag opened the session a handle names.
   * Used to mark operator actions and to keep an operator close honest.
   */
  handleOwnedBy(handle: string, clientKey: string): boolean {
    const parsed = parseSessionHandle(handle);
    if (parsed === null) return false;
    const entry = this.sessions.get(parsed.sessionId);
    return entry !== undefined && entry.clientKey === clientKey;
  }

  private usable(
    entry: SessionEntry,
    generation: number,
    phase: OperationPhase,
  ): { ok: false; error: OperationError } | null {
    if (entry.state === 'closed') {
      return this.failure('SESSION_CLOSED', phase, 'The session is closed.');
    }
    this.refresh(entry, this.now());
    if (entry.state === 'expired') {
      return this.failure(
        'SESSION_EXPIRED',
        phase,
        'The session expired; its JavaScript state is not recreated.',
      );
    }
    if (generation !== entry.generation) {
      return this.failure(
        'SESSION_GENERATION_STALE',
        phase,
        `The handle names generation ${generation}; the session is at ${entry.generation}.`,
        {
          nextStep:
            'The session was reset or reconfigured. Use the handle js_reset or session_resume returned, or call session_open for a new session.',
        },
      );
    }
    return null;
  }

  private refreshAll(at: number): void {
    for (const entry of this.sessions.values()) {
      this.refresh(entry, at);
    }
  }

  private refresh(entry: SessionEntry, at: number): void {
    if (entry.state !== 'open' || entry.expiresAtMs === null) {
      return;
    }
    if (at < entry.expiresAtMs) {
      return;
    }
    const snapshot = entry.scheduler.snapshot();
    if (
      snapshot.running !== null ||
      snapshot.queued.length > 0 ||
      this.managedCount(entry) > 0
    ) {
      return;
    }
    entry.state = 'expired';
    entry.managed.revoke(
      entry.generation,
      operationError(
        'SESSION_EXPIRED',
        'cleanup',
        'The owning session expired.',
      ),
    );
    if (entry.cleanupPromise === undefined) {
      // Expiry starts bounded cleanup but keeps the descriptor and the
      // admission reservation until the adapter observes release.
      entry.cleanupPromise = this.expireSession(entry).finally(() => {
        entry.cleanupPromise = undefined;
      });
    }
  }

  private async expireSession(entry: SessionEntry): Promise<void> {
    await this.settleControl(entry, () => entry.adapter.close());
    await this.settleOpenRecord(entry);
  }

  private async settleControl(
    entry: SessionEntry,
    run: () => Promise<KernelControlResult>,
  ): Promise<{ complete: boolean; certainty: 'proved' | 'uncertain' }> {
    try {
      await run();
    } catch {
      // A failed control call is observed through cleanup state, not hidden.
    }
    return this.observeAdapterCleanup(entry);
  }

  private observeAdapterCleanup(entry: SessionEntry): {
    complete: boolean;
    certainty: 'proved' | 'uncertain';
  } {
    const state = entry.adapter.reconcileCleanup();
    const complete =
      entry.adapterRetirement !== 'resetting' &&
      entry.adapterRetirement !== 'closing' &&
      state.complete &&
      state.certainty === 'proved';
    entry.cleanupComplete = complete;
    return { complete, certainty: complete ? 'proved' : 'uncertain' };
  }

  private async resetAdapter(entry: SessionEntry) {
    if (entry.state !== 'open') {
      if (entry.adapterRetirement === 'resetting')
        entry.adapterRetirement = null;
      return this.observeAdapterCleanup(entry);
    }
    try {
      await entry.adapter.reset();
    } catch {
      // Cleanup is decided from the adapter's retained ownership.
    } finally {
      if (entry.adapterRetirement === 'resetting')
        entry.adapterRetirement = 'reset';
    }
    await this.advanceAdapterRetirement(entry);
    return this.observeAdapterCleanup(entry);
  }

  private async advanceAdapterRetirement(entry: SessionEntry): Promise<void> {
    if (entry.state !== 'open') return;
    if (entry.adapterRetirement === 'reset') {
      if (entry.adapterConfigVersion === entry.configVersion) {
        entry.adapterRetirement = null;
        return;
      }
      if (!this.observeAdapterCleanup(entry).complete) return;
      await this.retireAdapter(entry);
    } else if (entry.adapterRetirement === 'closed') {
      this.installSuccessorAdapter(entry);
    }
  }

  private async waitForAdapter(
    entry: SessionEntry,
    generation: number,
    deadline: number,
    signal?: AbortSignal,
    requestId?: string,
  ) {
    while (entry.adapterRetirement !== null) {
      const failure = this.usable(entry, generation, 'admission');
      if (failure !== null) return failure;
      if (signal?.aborted) return this.withdrawnBeforeStart(requestId);
      const remaining = deadline - performance.now();
      if (remaining <= 0) return this.kernelCleanupTimeout(requestId);
      void this.advanceAdapterRetirement(entry);
      if (entry.adapterRetirement === null) return null;
      try {
        await sleep(Math.min(20, Math.ceil(remaining)), undefined, { signal });
      } catch (error) {
        if (signal?.aborted) return this.withdrawnBeforeStart(requestId);
        throw error;
      }
    }
    return null;
  }

  private withdrawnBeforeStart(requestId?: string) {
    return this.failure(
      'SESSION_RESET',
      'queue',
      requestId === undefined
        ? 'The request was withdrawn before it started.'
        : `request ${requestId} was withdrawn before it started`,
      requestId === undefined ? {} : { requestId },
    );
  }

  private kernelCleanupTimeout(requestId?: string) {
    return this.failure(
      'QUEUE_TIMEOUT',
      'queue',
      'The previous JavaScript kernel did not finish cleanup within the queue timeout.',
      {
        ...(requestId === undefined ? {} : { requestId }),
        dimension: 'js.queueTimeoutMs',
        retryable: true,
        nextStep: KERNEL_CLEANUP_NEXT_STEP,
      },
    );
  }

  private scheduleClosedSessionSettlement(entry: SessionEntry): void {
    if (
      this.disposed ||
      entry.state !== 'closed' ||
      !entry.openTerminal ||
      !entry.reservationHeld ||
      entry.cleanupPromise !== undefined ||
      this.evaluationReserved(entry) ||
      this.managedCount(entry) > 0
    ) {
      return;
    }
    // Close can report pending before the broker releases its last claim.
    // Keep the slot until its journal transition commits.
    entry.cleanupPromise = this.settleOpenRecord(entry, true)
      .then(() => undefined)
      .catch(() => {
        // Capacity reads retry a retained settlement.
      })
      .finally(() => {
        entry.cleanupPromise = undefined;
      });
  }

  private async refreshCapacity(): Promise<void> {
    this.refreshAll(this.now());
    const pending: Promise<void>[] = [];
    for (const entry of this.sessions.values()) {
      this.scheduleClosedSessionSettlement(entry);
      if (entry.cleanupPromise !== undefined)
        pending.push(entry.cleanupPromise);
    }
    await Promise.allSettled(pending);
  }

  async capacitySnapshot(): Promise<{
    used: number;
    limit: number;
    free: number;
    oldestExpiryAt: string | null;
  }> {
    await this.refreshCapacity();
    const now = this.now();
    const used = Math.max(
      this.admittedCount(),
      this.options.runtime.sessionCapacity?.().used ?? 0,
    );
    const limit = this.limits.sessions.maxAdmitted;
    let earliest: number | null = null;
    for (const entry of this.sessions.values()) {
      const activity = entry.scheduler.snapshot();
      if (
        !entry.reservationHeld ||
        entry.state !== 'open' ||
        entry.expiresAtMs === null ||
        entry.expiresAtMs <= now ||
        activity.running !== null ||
        activity.queued.length > 0 ||
        this.managedCount(entry) > 0
      )
        continue;
      earliest =
        earliest === null
          ? entry.expiresAtMs
          : Math.min(earliest, entry.expiresAtMs);
    }
    return {
      used,
      limit,
      free: Math.max(0, limit - used),
      oldestExpiryAt:
        earliest === null ? null : new Date(earliest).toISOString(),
    };
  }

  private admittedCount(): number {
    let count = 0;
    for (const entry of this.sessions.values()) {
      if (entry.reservationHeld) {
        count += 1;
      }
    }
    return count;
  }

  private sessionCapacityError(
    clientKey: string | undefined,
    admissionError?: OperationError,
  ): SessionResult<never> {
    const now = this.now();
    this.refreshAll(now);
    const holders: SessionCapacityHolder[] = [];
    let ownIdleHandle: string | undefined;
    let foreignTaggedHolder = false;
    let nextExpiry: number | null = null;
    let expiryCleanup = false;
    for (const entry of this.sessions.values()) {
      if (!entry.reservationHeld) continue;
      const own = entry.clientKey === (clientKey ?? '');
      foreignTaggedHolder ||= !own && entry.clientKey !== '';
      if (entry.state === 'expired') expiryCleanup = true;
      const handle = own
        ? sessionHandle(entry.sessionId, entry.generation, this.ownerFor(entry))
        : undefined;
      holders.push({
        label: own ? entry.label : null,
        ageMs: own ? Math.max(0, now - entry.createdAt) : null,
        idleMs: own ? Math.max(0, now - entry.lastActivityAt) : null,
        idleWindowMs: own ? entry.idleWindowMs : null,
        expiresAt:
          !own || entry.expiresAtMs === null
            ? null
            : new Date(entry.expiresAtMs).toISOString(),
        own,
        implicit: entry.implicit,
        ...(handle === undefined ? {} : { handle }),
      });
      const activity = entry.scheduler.snapshot();
      if (
        entry.state !== 'open' ||
        activity.running !== null ||
        activity.queued.length > 0 ||
        this.managedCount(entry) > 0
      )
        continue;
      ownIdleHandle ??= handle;
      if (entry.expiresAtMs !== null && entry.expiresAtMs > now)
        nextExpiry =
          nextExpiry === null
            ? entry.expiresAtMs
            : Math.min(nextExpiry, entry.expiresAtMs);
    }
    const live = this.options.runtime.sessionCapacity?.();
    const used = Math.max(holders.length, live?.used ?? 0);
    const limit = this.limits.sessions.maxAdmitted;
    const advice: string[] = [];
    const restartAdvice = live?.restartNextStep ?? admissionError?.nextStep;
    if (restartAdvice != null) advice.push(restartAdvice);
    if (ownIdleHandle !== undefined) {
      const slot = clientKey
        ? 'your idle slot'
        : 'an idle slot on this connection';
      advice.push(
        `To free ${slot}, call session_close with session=${ownIdleHandle}.`,
      );
    }

    if (foreignTaggedHolder)
      advice.push(
        'An operator can list holders with session_list allClients: true and close one that is reclaimable with session_close operator: true.',
      );
    if (nextExpiry !== null)
      advice.push(
        `You can also retry at ${new Date(nextExpiry).toISOString()} if the next idle session stays idle and finishes cleanup.`,
      );
    if (expiryCleanup)
      advice.push(
        'An expired session is still waiting for cleanup proof. Check capacity again shortly.',
      );
    const retryAfterMs =
      admissionError?.retryAfterMs ??
      live?.restartRetryAfterMs ??
      (expiryCleanup ? 1000 : nextExpiry === null ? null : nextExpiry - now);
    advice.push(
      'Ask the operator to raise NODE_REPL_IO_MAX_SESSIONS if this installation needs more persistent sessions. io_capabilities reports occupancy, the configured limit and restart-held slots.',
    );
    return this.failure(
      'CAPACITY_EXCEEDED',
      'admission',
      `${used} of ${limit} session slots are held.`,
      {
        dimension: 'sessions.maxAdmitted',
        retryable: true,
        ...(retryAfterMs === null ? {} : { retryAfterMs }),
        nextStep: advice.join(' '),
        sessionCapacity: {
          used,
          limit,
          holders,
          restartHeld: live?.restartHeld ?? 0,
        },
      },
    );
  }

  private managedCount(entry: SessionEntry): number {
    const hook = this.options.runtime.managedOperations;
    return (
      entry.managed.size +
      (hook === undefined ? 0 : Math.max(0, hook.count(entry.sessionId)))
    );
  }

  private isSessionClosed(entry: SessionEntry): boolean {
    return entry.state === 'closed';
  }

  private revokeManaged(
    entry: SessionEntry,
    generation: number,
    code: 'SESSION_RESET' | 'SESSION_CLOSED',
  ): string[] {
    // A stale retry cannot revoke work in a newer generation. The latch is
    // synchronous and precedes all lifecycle/journal waits.
    if (generation !== entry.generation || entry.state !== 'open') return [];
    return entry.managed.revoke(
      generation,
      operationError(
        code,
        'cleanup',
        'The owning session revoked this operation.',
      ),
    );
  }

  private evaluationReserved(entry: SessionEntry): boolean {
    for (const execution of entry.executions.values()) {
      if (execution.phase !== 'terminal') {
        return true;
      }
    }
    return false;
  }

  private sessionReservation(): Record<string, number> | undefined {
    const key = this.reservations.session;
    return key === undefined || key === null ? undefined : { [key]: 1 };
  }

  private evaluationReservation(): Record<string, number> | undefined {
    const key = this.reservations.evaluation;
    return key === undefined || key === null ? undefined : { [key]: 1 };
  }

  private createAdapter(
    cwd: string,
    envBaseline: NodeJS.ProcessEnv,
    desktopOwner: () => { sessionId: string; generation: number },
    entry: () => SessionEntry,
  ): KernelControl {
    return this.adapterFactory({
      desktopOwner,
      ...(this.options.runtime.captureKernel === undefined
        ? {}
        : {
            beforeKernelInit: (pid: number) => this.recordKernel(entry(), pid),
          }),
      cwd,
      homeDir: this.options.runtime.homeDir,
      tmpRootDir: this.options.runtime.tmpRootDir,
      policy: this.options.runtime.policy,
      readableRoots: [...this.options.runtime.readableRoots],
      envBaseline: { ...envBaseline },
      ...(this.options.runtime.preloadCua === undefined
        ? {}
        : { preloadCua: this.options.runtime.preloadCua }),
      ...(this.options.runtime.moduleRoots === undefined
        ? {}
        : { moduleRoots: [...this.options.runtime.moduleRoots] }),
    });
  }

  /**
   * Apply a changed configuration to later launches. A kernel that has not
   * launched can be replaced immediately; a live heap is left untouched and
   * rebuilt after its next reset or replacement.
   */
  private canRetireIdleAdapter(entry: SessionEntry): boolean {
    const manager = (entry.adapter as KernelControl & AdapterHostContext)
      .manager;
    return (
      entry.adapterRetirement === null &&
      entry.adapterConfigVersion !== entry.configVersion &&
      !this.evaluationReserved(entry) &&
      (manager === undefined || manager.getKernelPid?.() === null) &&
      this.observeAdapterCleanup(entry).complete
    );
  }

  private async retireAdapter(entry: SessionEntry): Promise<void> {
    entry.adapterRetirement = 'closing';
    entry.cleanupComplete = false;
    try {
      await entry.adapter.close();
    } catch {
      // A predecessor stays attached until all of its cleanup is proved.
    } finally {
      entry.adapterRetirement = 'closed';
    }
    this.installSuccessorAdapter(entry);
  }

  private installSuccessorAdapter(entry: SessionEntry): void {
    if (entry.state !== 'open' || !this.observeAdapterCleanup(entry).complete)
      return;
    entry.adapter = this.createAdapter(
      entry.cwd,
      entry.envBaseline,
      () => ({ sessionId: entry.sessionId, generation: entry.generation }),
      () => entry,
    );
    entry.usageGeneration = entry.generation;
    entry.adapterConfigVersion = entry.configVersion;
    entry.rootsRegistered = false;
    entry.adapterRetirement = null;
    entry.cleanupComplete = false;
  }

  /** Register configured module roots before the first evaluation. */
  private async ensureModuleRoots(
    entry: SessionEntry,
  ): Promise<{ ok: false; error: OperationError } | null> {
    if (entry.rootsRegistered) {
      return null;
    }
    const roots = this.options.runtime.moduleRoots ?? [];
    const manager = (entry.adapter as KernelControl & AdapterHostContext)
      .manager;
    try {
      if (manager?.addModuleRoot !== undefined) {
        for (const root of roots) {
          await manager.addModuleRoot(root);
        }
      }
      entry.rootsRegistered = true;
      return null;
    } catch (error) {
      return this.failure(
        'INTERNAL',
        'launch',
        `Configured module roots could not be registered: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private descriptor(entry: SessionEntry): SessionDescriptor {
    const snapshot = entry.scheduler.snapshot();
    const activeJobs =
      snapshot.queued.length +
      (snapshot.running === null ? 0 : 1) +
      this.managedCount(entry);
    return withSessionHandle({
      hostId: this.options.hostId,
      brokerInstance: this.options.brokerInstance,
      sessionId: entry.sessionId,
      generation: entry.generation,
      label: entry.label,
      cwd: entry.cwd,
      envBaselineId: entry.envBaselineId,
      configVersion: entry.configVersion,
      state: entry.state,
      backend: this.backendDescriptor(entry),
      capabilities: this.capabilities,
      limits: this.limits,
      activeJobs,
      usage: this.kernelUsage(entry),
      protocolVersion: this.limits.protocolVersion,
      createdAt: new Date(entry.createdAt).toISOString(),
      lastActivityAt: new Date(entry.lastActivityAt).toISOString(),
      expiresAt:
        entry.expiresAtMs === null
          ? null
          : new Date(entry.expiresAtMs).toISOString(),
    });
  }

  private kernelUsage(entry: SessionEntry): ResourceUsage {
    const unavailable: ResourceUsage = {
      rssBytes: null,
      cpuMs: null,
      openHandles: null,
    };
    // Logical generation changes precede the asynchronous adapter reset. Never
    // attribute its old cached observation to that successor in the meantime.
    if (entry.state !== 'open' || entry.usageGeneration !== entry.generation) {
      return unavailable;
    }
    const openHandles = this.kernelHandles(entry);
    try {
      const usage = entry.adapter.usage?.();
      if (
        usage == null ||
        typeof usage.rssBytes !== 'number' ||
        !Number.isSafeInteger(usage.rssBytes) ||
        usage.rssBytes < 0 ||
        typeof usage.cpuMs !== 'number' ||
        !Number.isSafeInteger(usage.cpuMs) ||
        usage.cpuMs < 0 ||
        usage.openHandles !== null
      ) {
        return { ...unavailable, openHandles };
      }
      return {
        rssBytes: usage.rssBytes,
        cpuMs: usage.cpuMs,
        openHandles,
      };
    } catch {
      // Optional observation failures must not alter session behavior.
      return { ...unavailable, openHandles };
    }
  }

  /**
   * The kernel process's open-handle count from the addon, checked against
   * the kernel's creation time. The identity is resolved once per kernel pid
   * from the native process snapshot; the kernel manager holds that child's
   * process handle, so its pid cannot be reused while it is reported.
   */
  private kernelHandles(entry: SessionEntry): number | null {
    try {
      const count = processHandleCount();
      const tree = processTreeService();
      const pid =
        (
          entry.adapter as KernelControl & AdapterHostContext
        ).manager?.getKernelPid?.() ?? null;
      if (count === undefined || tree === null || pid === null) return null;
      let identity = this.kernelIdentities.get(entry);
      if (identity?.pid !== pid) {
        const snapshot = tree.snapshot({ rootPid: pid, maxNodes: 1 });
        const node = snapshot.ok ? snapshot.result.nodes[0] : undefined;
        if (node === undefined || node.pid !== pid) return null;
        identity = { pid, createdAt: node.createdAt };
        this.kernelIdentities.set(entry, identity);
      }
      return count(identity);
    } catch {
      // Optional observation failures must not alter session behavior.
      return null;
    }
  }

  private backendDescriptor(
    entry?: SessionEntry,
  ): SessionDescriptor['backend'] {
    const manager =
      entry === undefined
        ? undefined
        : (entry.adapter as KernelControl & AdapterHostContext).manager;
    const pid = manager?.getKernelPid?.() ?? null;
    return {
      broker: { kind: 'typescript', version: this.limits.protocolVersion },
      kernel: {
        kind: 'node-persistent',
        nodeVersion: process.version,
        ...(pid === null ? {} : { processId: pid }),
      },
      native: structuredClone(
        this.options.nativeBackend ?? {
          kind: 'node-reference',
          version: 'none',
          workerIncarnation: null,
          cleanupScope: null,
        },
      ),
    };
  }

  private touch(entry: SessionEntry, at: number): void {
    entry.lastActivityAt = at;
    if (entry.state === 'open') {
      entry.expiresAtMs = at + entry.idleWindowMs;
    }
  }

  private lockFor(
    entry: SessionEntry,
    request: JsExecRequest,
  ): AdmissionCandidate {
    const owner = this.ownerFor(entry);
    const lookup: AdmissionCandidate['lookup'] = {
      lookupKind: 'evaluation',
      evaluation: {
        requestId: request.requestId,
        executionId: null,
        sessionId: entry.sessionId,
        generation: entry.generation,
        phase: 'queued',
        queuePosition: null,
        startedAt: null,
        terminal: null,
        outputByteCount: 0,
        artifacts: [],
      },
    };
    return {
      requestId: request.requestId,
      kind: 'evaluation',
      canonicalHash: this.hash({
        kind: 'evaluation',
        sessionId: entry.sessionId,
        generation: entry.generation,
        code: request.code,
        timeoutMs: this.clampTimeout(request.timeoutMs),
        title: request.title ?? null,
      }),
      owner,
      workerIncarnation: null,
      configVersion: entry.configVersion,
      lookup,
      reservations: this.evaluationReservation() ?? {},
    };
  }

  private ownerFor(entry: SessionEntry): Owner {
    return {
      hostId: this.options.hostId,
      brokerInstance: this.options.brokerInstance,
      sessionId: entry.sessionId,
      generation: entry.generation,
    };
  }

  private expectation(
    record: AdmissionRecord,
    owner: Owner | null,
  ): RecordExpectation {
    return {
      requestId: record.requestId,
      version: record.version,
      owner: owner ?? record.owner,
      workerIncarnation: record.workerIncarnation,
    };
  }

  private clampTimeout(timeoutMs: number | undefined): number {
    if (timeoutMs === undefined) {
      return this.limits.js.defaultTimeoutMs;
    }
    return Math.min(
      Math.max(1, Math.floor(timeoutMs)),
      this.limits.js.maxTimeoutMs,
    );
  }

  private resolveCwd(cwd: string): string | null {
    // The named path is the session identity: a symlinked or junctioned
    // directory keeps the caller's absolute path, and two names for one target
    // stay distinct. Resolution only makes a relative path absolute.
    const resolved = path.resolve(cwd);
    try {
      return fs.statSync(resolved).isDirectory() ? resolved : null;
    } catch {
      return null;
    }
  }

  private snapshotEnv(
    patch?: Readonly<Record<string, string | null>>,
    base: NodeJS.ProcessEnv = this.options.runtime.envBaseline,
  ): NodeJS.ProcessEnv {
    const snapshot: NodeJS.ProcessEnv = { ...base };
    if (patch !== undefined) {
      for (const [key, value] of Object.entries(patch)) {
        const existing = this.matchEnvKey(snapshot, key);
        if (value === null) {
          if (existing !== undefined) {
            delete snapshot[existing];
          }
          continue;
        }
        if (existing !== undefined && existing !== key) {
          delete snapshot[existing];
        }
        snapshot[key] = value;
      }
    }
    return snapshot;
  }

  private matchEnvKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      return key;
    }
    if (process.platform !== 'win32') {
      return undefined;
    }
    const folded = key.toUpperCase();
    return Object.keys(env).find((name) => name.toUpperCase() === folded);
  }

  private envBaselineId(env: NodeJS.ProcessEnv): string {
    const canonical = Object.keys(env)
      .sort()
      .map((key) => [key, env[key]] as const);
    return `env-${createHash('sha256')
      .update(JSON.stringify(canonical))
      .digest('hex')
      .slice(0, 16)}`;
  }

  private hash(value: unknown): string {
    return `sha256:${createHash('sha256')
      .update(this.canonicalJson(value))
      .digest('hex')}`;
  }

  private canonicalJson(value: unknown): string {
    if (Array.isArray(value)) {
      return `[${value.map((entry) => this.canonicalJson(entry)).join(',')}]`;
    }
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map(
          (key) => `${JSON.stringify(key)}:${this.canonicalJson(record[key])}`,
        )
        .join(',')}}`;
    }
    return JSON.stringify(value ?? null);
  }

  private remember(requestId: string, result: SessionResult<JsResult>): void {
    if (this.results.size >= RESULT_CACHE_MAX) {
      const oldest = this.results.keys().next().value;
      if (oldest !== undefined) {
        this.results.delete(oldest);
      }
    }
    this.results.set(requestId, result);
  }

  private inFlightResult(
    entry: SessionEntry,
    requestId: string,
  ): Promise<SessionResult<JsResult>> | undefined {
    const execution = entry.executions.get(requestId);
    if (execution === undefined || execution.phase === 'terminal') {
      return undefined;
    }
    // Share the actual completion so a duplicate observes the same envelope,
    // including an interruption or an uncertain settlement.
    return (
      execution.completion ??
      new Promise<SessionResult<JsResult>>((resolve) => {
        void execution.settled.then(() => {
          resolve(this.results.get(requestId) ?? this.notRetained(requestId));
        });
      })
    );
  }

  private notRetained(requestId: string): SessionResult<JsResult> {
    return this.failure(
      'OPERATION_TERMINAL',
      'lookup',
      'The evaluation is terminal; this broker holds no result payload for it.',
      { requestId },
    );
  }

  private finishEnvelope(
    _result: undefined,
    outcome: SettlementOutcome,
    error: OperationError,
  ): SessionResult<JsResult> {
    if (outcome.kind === 'committed') {
      return { ok: false, error };
    }
    return { ok: false, error: { ...outcome.error, certainty: 'uncertain' } };
  }

  private mapDecision(
    decision: Exclude<AdmissionDecision, { kind: 'committed' }>,
    phase: OperationPhase,
  ): SessionResult<never> {
    if (decision.kind === 'retained') {
      const cached = this.results.get(decision.record.requestId);
      if (cached !== undefined) {
        return cached as SessionResult<never>;
      }
      if (decision.record.lookup.lookupKind === 'session') {
        const live = this.sessions.get(
          decision.record.lookup.session.sessionId,
        );
        if (live === undefined) {
          return { ok: true, result: decision.record.lookup.session as never };
        }
        if (live.state === 'closed') {
          return this.failure(
            'SESSION_CLOSED',
            phase,
            'The session is closed.',
          );
        }
        return { ok: true, result: this.descriptor(live) as never };
      }
      return this.failure(
        'OPERATION_TERMINAL',
        phase,
        'The retained record is terminal; this broker holds no result payload for it.',
        { requestId: decision.record.requestId },
      );
    }
    if (decision.kind === 'uncertain') {
      return {
        ok: false,
        error: { ...decision.error, certainty: 'uncertain' },
      };
    }
    return { ok: false, error: decision.error };
  }

  private failure(
    code: ErrorCode,
    phase: OperationPhase,
    message: string,
    extra: Omit<OperationError, 'code' | 'phase' | 'message' | 'retryable'> & {
      retryable?: boolean;
    } = {},
  ): { ok: false; error: OperationError } {
    return {
      ok: false,
      error: operationError(code, phase, message, {
        hostId: this.options.hostId,
        ...extra,
      }),
    };
  }

  private unexpected(
    error: unknown,
    phase: OperationPhase,
  ): { ok: false; error: OperationError } {
    return this.failure(
      'INTERNAL',
      phase,
      error instanceof Error ? error.message : String(error),
    );
  }

  private trimExecutions(entry: SessionEntry): void {
    const excess = entry.executions.size - RESULT_CACHE_MAX;
    if (excess <= 0) {
      return;
    }
    for (const [requestId, execution] of entry.executions) {
      if (execution.phase === 'terminal') {
        entry.executions.delete(requestId);
        if (entry.executions.size <= RESULT_CACHE_MAX) {
          return;
        }
      }
    }
  }
}
