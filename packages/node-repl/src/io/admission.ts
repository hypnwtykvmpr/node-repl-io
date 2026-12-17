/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Durable serialized admission and recovery for the managed-I/O broker.
 *
 * The public seam is `AdmissionService` from `admission-types.ts`. This module
 * does not execute work, launch processes, open endpoints, inspect request
 * content, or call back into registry/session locks. Callers keep the documented
 * lock order and recheck their revocation signal at the actual dispatch barrier.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { withSessionHandle } from '../sessions/handles.js';

import {
  isSessionKernelIdentity,
  JournalError,
  JournalStore,
} from './journal.js';
import { MAX_SESSION_KERNELS } from './admission-types.js';
import { SerializedDrainAdmission } from './drain-admission.js';
import type {
  DrainAdmissionCoordinator,
  DrainBounds,
} from './drain-contract.js';
import type {
  JournalOpenResult,
  JournalOptions,
  JournalRecovery,
} from './journal.js';
import { capacityNextStep } from './response.js';
import type {
  AdmissionCandidate,
  AdmissionDecision,
  AdmissionEvent,
  AdmissionKind,
  AdmissionRecord,
  AdmissionService,
  AdmissionSnapshot,
  RecordExpectation,
  ReservationPlan,
  SessionKernelIdentity,
  TransitionDecision,
} from './admission-types.js';
import type {
  LostReason,
  OperationError,
  Owner,
  RequestId,
  RetryTimestamp,
} from './types.js';
import {
  isExactU64,
  isOwner,
  isPlainObject,
  parseRequestIdTimestamp,
} from './validation.js';

const DEFAULT_MAX_RECORDS = 100_000;
const DEFAULT_RETENTION_MS = 86_400_000;
const DEFAULT_MAX_CLOCK_SKEW_MS = 300_000;
const DEFAULT_MAX_FRAME_BYTES = 262_144;
const DEFAULT_COMPACT_AT_BYTES = 8_388_608;
export const INSTALLATION_ID_FILE = 'installation-id';
const INSTALLATION_ID_PATTERN = /^[0-9a-f]{32}$/;
const RESTART_RECHECK_MS = 5000;
const RESTART_SESSION_ADVICE = `A new session_open rechecks recorded kernel exits at most once every ${RESTART_RECHECK_MS / 1000} seconds. Retry after the recheck window. For rows missing proof, ask the installation operator to stop the hub, verify the old kernels exited, and preview recovery with npm run recover-slots -- --backup <copy> --hub-port <port>. See SETUP.md#recover-slots-after-a-broker-restart.`;

const KINDS: ReadonlySet<string> = new Set<AdmissionKind>([
  'session',
  'evaluation',
  'operation',
  'endpoint',
  'drain',
]);

const EVENT_KINDS: ReadonlySet<string> = new Set([
  'dispatch',
  'session-kernel',
  'terminal',
  'lost',
  'resolve',
]);

export interface AdmissionServiceOptions {
  /** Injected runtime-resolved installation directory. */
  readonly directory: string;
  /** Effective logical capacity per reservation key. */
  readonly capacity: Readonly<Record<string, number>>;
  readonly maxRecords?: number;
  readonly retentionMs?: number;
  readonly maxClockSkewMs?: number;
  readonly maxFrameBytes?: number;
  readonly maxJournalBytes?: number;
  readonly compactAtBytes?: number;
  readonly offlineRecovery?: JournalOptions['offlineRecovery'];
  /** Wall clock sampled once for the startup retry seed. */
  readonly now?: () => number;
  /** Continuous elapsed-time source within this broker. */
  readonly monotonicNow?: () => number;
  /** Development fault probe; runs after a journal write and before fsync. */
  readonly beforeSync?: () => void | Promise<void>;
  /** Native observation of an exact recorded kernel identity. */
  readonly observeSessionKernelExits?: () => (
    identity: SessionKernelIdentity,
  ) => boolean;
  /** Optional observer of newly submitted durable decisions, never replay reads. */
  readonly diagnostics?: {
    timing(
      stage: 'admission',
      durationMs: number,
      owner?: { readonly sessionId: string; readonly generation: number },
    ): void;
  };
}

interface NormalizedCandidate extends AdmissionCandidate {
  readonly requestIdTimestamp: RetryTimestamp;
}

interface PublishedView {
  readonly records: ReadonlyMap<RequestId, AdmissionRecord>;
  readonly reservations: ReservationPlan;
}

/** Scalar observations of the last published journal view; no record payloads. */
export interface AdmissionDiagnostics {
  readonly admissions: number;
  readonly pinned: number;
  readonly cap: number;
  readonly drainRetained: number;
  /** Actual journal writes in progress, excluding not-yet-started queued work. */
  readonly pendingWrites: number;
  readonly reservations: ReservationPlan;
  readonly capacity: Readonly<Record<string, number>>;
}

type Rejection = { ok: false; error: OperationError };
type Acceptance = { ok: true; value: NormalizedCandidate };

function makeError(
  code: OperationError['code'],
  phase: OperationError['phase'],
  message: string,
  extra: Partial<OperationError> = {},
): OperationError {
  const error = { code, phase, message, retryable: false, ...extra };
  if (code === 'CAPACITY_EXCEEDED' && error.nextStep === undefined)
    error.nextStep = capacityNextStep(error);
  return error;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function lostLookupError(): OperationError {
  return makeError(
    'INTERNAL',
    'cleanup',
    'owning process was lost; retained data remains',
    { certainty: 'uncertain' },
  );
}

function projectLostLookup(
  lookup: AdmissionCandidate['lookup'],
  reason: LostReason,
): AdmissionCandidate['lookup'] {
  if (lookup.lookupKind === 'operation') {
    return {
      lookupKind: 'operation',
      operation: {
        ...lookup.operation,
        terminal: 'lost',
        terminalCause: { kind: 'lost', reason },
        outputComplete: false,
        cleanupComplete: false,
        cleanupCertainty: 'uncertain',
      },
    };
  }
  if (lookup.lookupKind === 'evaluation') {
    return {
      lookupKind: 'evaluation',
      evaluation: {
        ...lookup.evaluation,
        phase: 'terminal',
        terminal: 'lost',
      },
    };
  }
  if (lookup.lookupKind === 'session') {
    return {
      lookupKind: 'session',
      session: {
        ...lookup.session,
        state: 'closed',
        expiresAt: null,
        activeJobs: 0,
      },
    };
  }
  if (lookup.lookupKind === 'endpoint') {
    return {
      lookupKind: 'endpoint',
      endpoint: {
        ...lookup.endpoint,
        state: 'failed',
        error: lostLookupError(),
      },
    };
  }
  return {
    lookupKind: 'drain',
    drain: {
      ...lookup.drain,
      state: 'lost',
      admission: 'stopped',
      cleanup: {
        ...lookup.drain.cleanup,
        complete: false,
        certainty: 'uncertain',
      },
    },
  };
}

function projectLostRecord(
  record: AdmissionRecord,
  reason: LostReason,
): AdmissionRecord {
  return {
    ...record,
    phase: 'lost',
    version: record.version + 1,
    lookup: projectLostLookup(record.lookup, reason),
    lifecycleResolvedAt: null,
    reservationsReleased: false,
    lostReason: reason,
  };
}

function sessionScope(
  owner: Pick<Owner, 'hostId' | 'brokerInstance' | 'sessionId'>,
): string {
  return JSON.stringify([owner.hostId, owner.brokerInstance, owner.sessionId]);
}

function projectOutwardRecord(record: AdmissionRecord): AdmissionRecord {
  const projected = clone(record);
  delete projected.sessionKernels;
  if (record.phase !== 'lost' || record.reservationsReleased) {
    return projected;
  }
  return {
    ...projected,
    lookup: projectLostLookup(record.lookup, record.lostReason ?? 'unknown'),
  };
}

function sameOwner(left: Owner | null, right: Owner | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.hostId === right.hostId &&
    left.brokerInstance === right.brokerInstance &&
    left.sessionId === right.sessionId &&
    left.generation === right.generation
  );
}

function normalizeReservations(value: unknown): ReservationPlan | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const plan: Record<string, number> = {};
  for (const [key, amount] of Object.entries(value)) {
    if (key.length === 0 || !isExactU64(amount)) {
      return null;
    }
    plan[key] = amount;
  }
  return plan;
}

function normalizeCandidate(candidate: unknown): Acceptance | Rejection {
  if (!isPlainObject(candidate)) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'candidate is not an object',
      ),
    };
  }
  const value = candidate as unknown as Partial<AdmissionCandidate>;
  const requestIdTimestamp = parseRequestIdTimestamp(value.requestId);
  if (requestIdTimestamp === null) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'requestId is not a supported canonical identity',
      ),
    };
  }
  if (typeof value.kind !== 'string' || !KINDS.has(value.kind)) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'admission kind is invalid',
      ),
    };
  }
  if (
    typeof value.canonicalHash !== 'string' ||
    value.canonicalHash.length === 0
  ) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'canonicalHash must be a non-empty digest string',
      ),
    };
  }
  if (!(value.owner === null || isOwner(value.owner))) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'owner snapshot is invalid',
      ),
    };
  }
  if (
    !(
      value.workerIncarnation === null ||
      typeof value.workerIncarnation === 'string'
    )
  ) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'workerIncarnation must be null or a string',
      ),
    };
  }
  if (!(value.configVersion === null || isExactU64(value.configVersion))) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'configVersion must be null or an exact integer',
      ),
    };
  }
  if (!isPlainObject(value.lookup) || value.lookup.lookupKind !== value.kind) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'lookup kind must match the admission kind',
      ),
    };
  }
  const reservations = normalizeReservations(value.reservations);
  if (reservations === null) {
    return {
      ok: false,
      error: makeError(
        'ARGUMENT_INVALID',
        'admission',
        'reservations must be non-negative exact integers',
      ),
    };
  }

  return {
    ok: true,
    value: {
      requestId: value.requestId as RequestId,
      kind: value.kind,
      canonicalHash: value.canonicalHash,
      owner: value.owner === null ? null : clone(value.owner),
      workerIncarnation: value.workerIncarnation,
      configVersion: value.configVersion,
      lookup: clone(value.lookup),
      reservations,
      requestIdTimestamp,
    },
  };
}

function normalizeExpectation(expected: unknown): RecordExpectation | null {
  if (!isPlainObject(expected)) {
    return null;
  }
  const value = expected as unknown as Partial<RecordExpectation>;
  if (
    typeof value.requestId !== 'string' ||
    value.requestId.length === 0 ||
    !isExactU64(value.version) ||
    !(value.owner === null || isOwner(value.owner)) ||
    !(
      value.workerIncarnation === null ||
      typeof value.workerIncarnation === 'string'
    )
  ) {
    return null;
  }
  return {
    requestId: value.requestId,
    version: value.version,
    owner: value.owner === null ? null : clone(value.owner),
    workerIncarnation: value.workerIncarnation,
  };
}

function normalizeEvent(event: unknown): AdmissionEvent | null {
  if (!isPlainObject(event)) {
    return null;
  }
  const value = event as unknown as Partial<AdmissionEvent>;
  if (typeof value.kind !== 'string' || !EVENT_KINDS.has(value.kind)) {
    return null;
  }
  if (!isPlainObject(value.lookup)) {
    return null;
  }
  const lookup = clone(value.lookup);
  if (value.kind === 'dispatch') {
    if (typeof value.startToken !== 'string' || value.startToken.length === 0) {
      return null;
    }
    if (
      value.trackSessionKernels !== undefined &&
      (value.trackSessionKernels !== true || lookup.lookupKind !== 'session')
    )
      return null;
    return {
      kind: 'dispatch',
      startToken: value.startToken,
      lookup,
      ...(value.trackSessionKernels === true
        ? { trackSessionKernels: true }
        : {}),
    };
  }
  if (value.kind === 'session-kernel') {
    if (
      lookup.lookupKind !== 'session' ||
      (value.identity !== null && !isSessionKernelIdentity(value.identity))
    )
      return null;
    return { kind: 'session-kernel', lookup, identity: clone(value.identity) };
  }
  if (value.kind === 'terminal') {
    if (value.sessionCleanupProved !== undefined) {
      if (
        value.sessionCleanupProved !== true ||
        lookup.lookupKind !== 'session' ||
        !isPlainObject(lookup.session) ||
        lookup.session.state !== 'closed'
      )
        return null;
      return { kind: 'terminal', lookup, sessionCleanupProved: true };
    }
    return { kind: 'terminal', lookup };
  }
  if (value.kind === 'lost') {
    return { kind: 'lost', lookup };
  }
  return { kind: 'resolve', lookup };
}

function loadInstallationId(directory: string, existingOnly = false): string {
  const path = join(directory, INSTALLATION_ID_FILE);
  try {
    const existing = readFileSync(path, 'utf8').trim();
    if (!INSTALLATION_ID_PATTERN.test(existing)) {
      throw new JournalError(
        'corrupt-journal',
        'installation identity file is invalid',
        { file: INSTALLATION_ID_FILE },
      );
    }
    return existing;
  } catch (error) {
    if (existingOnly || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const created = randomBytes(16).toString('hex');
  try {
    const fd = openSync(path, 'wx');
    try {
      writeSync(fd, created);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return created;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = readFileSync(path, 'utf8').trim();
      if (INSTALLATION_ID_PATTERN.test(existing)) {
        return existing;
      }
    }
    throw error;
  }
}

export class DurableAdmissionService implements AdmissionService {
  readonly installationId: string;

  private readonly journal: JournalStore;
  private readonly records = new Map<RequestId, AdmissionRecord>();
  private readonly reservations = new Map<string, number>();
  private readonly startTokens = new Map<string, RequestId>();
  private readonly tokenByRequest = new Map<RequestId, string>();
  private readonly capacity: Readonly<Record<string, number>>;
  private readonly maxRecords: number;
  private readonly retentionMs: number;
  private readonly maxClockSkewMs: number;
  private readonly wallNow: () => number;
  private readonly monotonicNow: () => number;
  private readonly wallSeed: number;
  private readonly monotonicStart: number;
  private lastRetry: number;
  private retryAdjustment = 0;
  private recovered: boolean;
  private readonly offlineRecovery: boolean;
  private storageFailed = false;
  private storageCause: unknown = null;
  private warning: string | null = null;
  private isClosed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private published: PublishedView;
  private readonly pendingRequests = new Set<RequestId>();
  private ready: Promise<void> | null = null;
  private reservedJournalBytes = 0;
  private readonly diagnosticSink: AdmissionServiceOptions['diagnostics'];
  private readonly observeSessionKernelExits: NonNullable<
    AdmissionServiceOptions['observeSessionKernelExits']
  >;
  private nextRestartCheck = -Infinity;
  private readonly restartSessions = new Set<RequestId>();
  private drainAdmission: SerializedDrainAdmission | null = null;

  private constructor(
    options: AdmissionServiceOptions,
    journal: JournalStore,
    loaded: JournalOpenResult,
    installationId: string,
  ) {
    this.offlineRecovery = options.offlineRecovery !== undefined;
    this.recovered = this.offlineRecovery;
    this.diagnosticSink = options.diagnostics;
    this.observeSessionKernelExits =
      options.observeSessionKernelExits ?? (() => () => false);
    this.capacity = { ...options.capacity };
    for (const [key, value] of Object.entries(this.capacity)) {
      if (key.length === 0 || !isExactU64(value)) {
        throw new RangeError(
          'capacity entries must be non-negative exact integers',
        );
      }
    }
    this.maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
    if (!isExactU64(this.maxRecords)) {
      throw new RangeError('maxRecords must be a non-negative exact integer');
    }
    if (!isExactU64(this.retentionMs) || this.retentionMs === 0) {
      throw new RangeError('retentionMs must be a positive exact integer');
    }
    if (!isExactU64(this.maxClockSkewMs)) {
      throw new RangeError(
        'maxClockSkewMs must be a non-negative exact integer',
      );
    }

    this.wallNow = options.now ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.journal = journal;
    this.installationId = installationId;
    for (const record of loaded.records) {
      this.retain(record);
    }
    for (const record of loaded.uncertain) {
      if (!this.records.has(record.requestId)) {
        this.retain(record);
      }
    }
    const wall = Math.floor(this.wallNow());
    this.wallSeed = Math.max(
      loaded.retryTimestamp,
      Number.isFinite(wall) ? wall : 0,
    );
    this.monotonicStart = this.monotonicNow();
    this.lastRetry = this.wallSeed;
    for (const record of this.records.values()) {
      if (!record.reservationsReleased) {
        this.addReservations(record.reservations);
      }
    }
    this.pruneExpiredMemory(this.retryTimestamp());
    this.published = this.buildView();
  }

  static async open(
    options: AdmissionServiceOptions,
  ): Promise<DurableAdmissionService> {
    const journal = await JournalStore.open({
      directory: options.directory,
      maxFrameBytes: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
      maxJournalBytes: options.maxJournalBytes,
      compactAtBytes: options.compactAtBytes ?? DEFAULT_COMPACT_AT_BYTES,
      beforeSync: options.beforeSync,
      offlineRecovery: options.offlineRecovery,
      now: options.now,
    });
    try {
      const installationId = loadInstallationId(
        journal.directory,
        options.offlineRecovery !== undefined,
      );
      const service = new DurableAdmissionService(
        options,
        journal,
        journal.loaded,
        installationId,
      );
      try {
        await service.recover();
      } catch (error) {
        await service.close();
        throw error;
      }
      return service;
    } catch (error) {
      await journal.close();
      throw error;
    }
  }

  get storageRecovery(): Readonly<JournalRecovery> {
    return this.journal.recovery;
  }

  get storageWarning(): string | null {
    return this.warning;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  get pendingRequestIds(): readonly RequestId[] {
    return [...this.pendingRequests];
  }

  /** One coordinator shares the ordinary request index and transaction queue. */
  createDrainCoordinator(options: {
    readonly brokerInstance: string;
    readonly bounds: DrainBounds;
  }): DrainAdmissionCoordinator {
    this.assertOpen();
    if (this.drainAdmission !== null)
      throw new Error('drain coordinator already exists');
    const coordinator = new SerializedDrainAdmission({
      installationId: this.installationId,
      brokerInstance: options.brokerInstance,
      bounds: structuredClone(options.bounds),
      maxClockSkewMs: this.maxClockSkewMs,
      serialize: (action) => this.enqueue(action),
      ready: async () => {
        this.assertOpen();
        await this.ensureRecoveredInternal();
        if (this.storageFailed)
          throw new Error('ordinary admission storage remains uncertain');
      },
      now: () => this.retryTimestamp(),
      seedRetryTimestamp: (floor) => {
        const current = this.retryTimestamp();
        if (floor > current) this.retryAdjustment += floor - current;
        this.lastRetry = Math.max(current, floor);
      },
      records: () => [...this.records.values()],
      retained: (record, now) => this.isRetained(record, now),
    });
    this.drainAdmission = coordinator;
    return coordinator;
  }

  /** Does not join the transaction queue, reconcile, prune, or read the disk. */
  diagnostics(): AdmissionDiagnostics {
    const view = this.published;
    const now = this.retryTimestamp();
    let admissions = 0;
    let pinned = 0;
    let drainRetained = 0;
    for (const record of view.records.values()) {
      if (!this.isRetained(record, now)) continue;
      admissions += 1;
      if (!record.reservationsReleased || record.lifecycleResolvedAt === null) {
        pinned += 1;
      }
      if (record.lookup.lookupKind === 'drain') drainRetained += 1;
    }
    return Object.freeze({
      admissions,
      pinned,
      cap: this.maxRecords,
      drainRetained,
      pendingWrites: this.pendingRequests.size,
      reservations: Object.freeze({ ...view.reservations }),
      capacity: Object.freeze({ ...this.capacity }),
    });
  }

  retryTimestamp(): RetryTimestamp {
    this.assertOpen();
    const sample = this.monotonicNow();
    const elapsed = Number.isFinite(sample)
      ? Math.max(0, Math.floor(sample - this.monotonicStart))
      : 0;
    const next = this.wallSeed + elapsed + this.retryAdjustment;
    if (next > this.lastRetry) {
      this.lastRetry = next;
    }
    return this.lastRetry;
  }

  admitOrResolve(candidate: AdmissionCandidate): Promise<AdmissionDecision> {
    const started = this.diagnosticNow();
    return this.enqueue(async () => {
      const decision = await this.admitOrResolveInternal(candidate);
      // Cache hits and pre-transaction refusals did not submit a durable write.
      if (
        decision.kind === 'committed' ||
        (decision.kind === 'uncertain' && decision.record !== null)
      ) {
        const finished = this.diagnosticNow();
        if (started !== null && finished !== null && finished >= started) {
          const owner = decision.record?.owner;
          try {
            this.diagnosticSink?.timing(
              'admission',
              finished - started,
              owner == null
                ? undefined
                : { sessionId: owner.sessionId, generation: owner.generation },
            );
          } catch {
            /* Observation cannot change a durable decision. */
          }
        }
      }
      return decision;
    });
  }

  /**
   * PRC-01: persist a provisional row before an operation handle is published.
   * Idempotent per request id; the full admission supersedes the same row in
   * place, and recovery marks an unsuperseded row lost.
   */
  ensureProvisional(
    candidate: AdmissionCandidate,
  ): Promise<
    { ok: true; record: AdmissionRecord } | { ok: false; error: OperationError }
  > {
    return this.enqueue(async () => {
      try {
        await this.ensureRecoveredInternal();
      } catch (error) {
        this.markStorageFailure(error);
        return { ok: false, error: this.storageError('admission', error) };
      }
      if (this.storageFailed)
        return {
          ok: false,
          error: this.storageError('admission', this.storageCause),
        };
      const normalized = normalizeCandidate(candidate);
      if (!normalized.ok) return { ok: false, error: normalized.error };
      const value = normalized.value;
      const now = this.retryTimestamp();
      const existing = this.records.get(value.requestId);
      if (existing !== undefined) {
        if (!sameIdentity(existing, value))
          return {
            ok: false,
            error: makeError(
              'REQUEST_CONFLICT',
              'admission',
              'requestId was already admitted with different canonical parameters',
            ),
          };
        return { ok: true, record: clone(existing) };
      }
      const drainRefusal = this.drainAdmission?.refuseFresh(value.requestId);
      if (drainRefusal != null) return { ok: false, error: drainRefusal };
      const ageRefusal = this.requestIdAgeRefusal(
        value.requestIdTimestamp,
        now,
      );
      if (ageRefusal !== null) return { ok: false, error: ageRefusal };
      this.pruneExpiredMemory(now);
      if (this.records.size >= this.maxRecords)
        return {
          ok: false,
          error: makeError(
            'CAPACITY_EXCEEDED',
            'admission',
            'retained admission record cap is reached',
            { dimension: 'records', scope: 'global' },
          ),
        };
      const record: AdmissionRecord = {
        requestId: value.requestId,
        kind: value.kind,
        canonicalHash: value.canonicalHash,
        owner: value.owner,
        workerIncarnation: null,
        configVersion: value.configVersion,
        lookup: value.lookup,
        // Capacity is reserved by the full admission, never twice.
        reservations: {},
        version: 1,
        phase: 'admitted',
        provisional: true,
        requestIdTimestamp: value.requestIdTimestamp,
        admittedAt: now,
        lifecycleResolvedAt: null,
        reservationsReleased: false,
      };
      let frameBytes: number;
      try {
        this.verifyFutureFrames(record);
        frameBytes = this.journal.measurePut(record, now);
      } catch (error) {
        const rejection = this.journalRejection(error, 'admission');
        if (rejection !== null) return { ok: false, error: rejection };
        throw error;
      }
      const reserve = this.journalReserve(record);
      if (!this.hasJournalRoom(frameBytes, reserve))
        await this.maybeCompact(true);
      if (!this.hasJournalRoom(frameBytes, reserve))
        return {
          ok: false,
          error: makeError(
            'CAPACITY_EXCEEDED',
            'admission',
            'ordinary journal capacity including reserved control space is exhausted',
            { dimension: 'journal-bytes', scope: 'global' },
          ),
        };
      try {
        await this.journal.appendPut(record, now);
      } catch (error) {
        const rejection = this.journalRejection(error, 'admission');
        if (rejection !== null) return { ok: false, error: rejection };
        this.markStorageFailure(error);
        return { ok: false, error: this.storageError('admission', error) };
      }
      this.retain(record);
      this.publish();
      await this.maybeCompact();
      return { ok: true, record: clone(record) };
    });
  }

  /** Best-effort: an unsuperseded provisional row becomes lost, never guessed. */
  abandonProvisional(requestId: RequestId): Promise<void> {
    return this.enqueue(async () => {
      if (this.storageFailed) return;
      const record = this.records.get(requestId);
      if (record === undefined || record.provisional !== true) return;
      try {
        const { provisional: _provisional, ...base } = record;
        // This broker abandoned the row in-process: it knows the owner is gone
        // and knows nothing about a restart, so it does not name one.
        const lost = projectLostRecord(base as AdmissionRecord, 'unknown');
        const updated = { ...lost, version: record.version + 1 };
        await this.journal.appendPut(updated, this.retryTimestamp());
        this.retain(updated);
        this.publish();
      } catch (error) {
        // The write stays best-effort, but a failed append leaves storage
        // uncertain, and that must be marked before this serialization
        // releases so no later writer trusts the journal. Recovery marks an
        // unsuperseded row lost on restart.
        this.markStorageFailure(error);
      }
    });
  }

  /**
   * Best-effort: resolve an unsuperseded provisional row as the refusal that
   * stopped it. A refused start is a durable outcome, not a loss.
   */
  refuseProvisional(
    requestId: RequestId,
    error: OperationError,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (this.storageFailed) return;
      const record = this.records.get(requestId);
      if (record === undefined || record.provisional !== true) return;
      if (
        record.kind !== 'operation' ||
        record.lookup.lookupKind !== 'operation'
      )
        return;
      const { provisional: _provisional, ...base } = record;
      const now = this.retryTimestamp();
      const refusal = clone(error);
      const refused: AdmissionRecord = {
        ...base,
        version: record.version + 1,
        phase: 'terminal',
        lifecycleResolvedAt: now,
        reservationsReleased: true,
        refusal,
        lookup: {
          lookupKind: 'operation',
          operation: {
            ...record.lookup.operation,
            state: 'draining',
            terminal: 'failed',
            terminalCause: { kind: 'launch-failure', error: refusal },
            outputComplete: false,
            // Nothing ran: there is no effect to clean up and no stream to
            // finalize, so absence is proved rather than pending.
            cleanupComplete: true,
            cleanupCertainty: 'proved',
          },
        },
      };
      // A refusal frame is larger than the provisional row it replaces and the
      // row's own reserve pays for it, so the append follows the durable
      // transition path. A frame the journal refuses settles the row as lost.
      await this.appendResolvedRow(base, refused, now);
    });
  }

  /**
   * Append one resolved row exactly as a durable transition does: verify the
   * frame, append it, map a journal rejection. The row's own reserve pays for
   * the frame, so no room gate belongs here — `transitionInternal` has none,
   * and a gate would refuse every pre-launch settlement at ordinary fullness.
   *
   * A frame the journal genuinely refuses cannot carry the known outcome. The
   * row then settles as the lost/unknown projection, resolved and released in
   * the same serialization: leaving it provisional would strand an ownerless
   * admitted row in a serving process, pin a retained record and loop a replay
   * on admission settling. Nothing ran and cleanup is proved, so no later
   * participant would ever resolve it. The provisional write already proved
   * every resolved and lost twin fits the journal.
   */
  private async appendResolvedRow(
    base: AdmissionRecord,
    resolved: AdmissionRecord,
    now: RetryTimestamp,
  ): Promise<void> {
    try {
      this.verifyFutureFrames(resolved);
      await this.journal.appendPut(resolved, now);
    } catch (error) {
      if (this.journalRejection(error, 'cleanup') === null) {
        // A journal failure in this process says nothing about a restart, so the
        // live view keeps the evidence rather than an ownerless admitted row.
        this.markStorageFailure(error);
        this.retain(projectLostRecord(base, 'unknown'));
        this.publish();
        return;
      }
      await this.appendLostRow(base, now);
      return;
    }
    this.retain(resolved);
    this.publish();
  }

  /**
   * The settlement of last resort: the lost/unknown outcome, resolved and
   * released so the row prunes, replays as lost, and never holds a record.
   * Unbounded here by design — the provisional write proved this frame fits.
   */
  private async appendLostRow(
    base: AdmissionRecord,
    now: RetryTimestamp,
  ): Promise<void> {
    const lost: AdmissionRecord = {
      ...projectLostRecord(base, 'unknown'),
      version: base.version + 1,
      lifecycleResolvedAt: now,
      reservationsReleased: true,
    };
    try {
      await this.journal.appendPut(lost, now);
    } catch (error) {
      if (this.journalRejection(error, 'cleanup') === null)
        this.markStorageFailure(error);
      return;
    }
    this.retain(lost);
    this.publish();
  }

  /**
   * Best-effort: resolve an unsuperseded provisional row with the terminal its
   * owner already reached before launch. A deadline, a cancel or a revoked
   * session that ends an operation during preparation is a durable outcome, so
   * the row carries it — resolved, with its reservations released — and neither
   * a lookup nor a replay may report that outcome as a loss.
   */
  resolveProvisional(
    requestId: RequestId,
    lookup: AdmissionCandidate['lookup'],
  ): Promise<void> {
    return this.enqueue(async () => {
      if (this.storageFailed) return;
      const record = this.records.get(requestId);
      if (record === undefined || record.provisional !== true) return;
      if (
        lookup.lookupKind !== 'operation' ||
        record.kind !== 'operation' ||
        record.lookup.lookupKind !== 'operation'
      )
        return;
      const { provisional: _provisional, ...base } = record;
      const now = this.retryTimestamp();
      const resolved: AdmissionRecord = {
        ...base,
        version: record.version + 1,
        phase: 'terminal',
        lifecycleResolvedAt: now,
        reservationsReleased: true,
        lookup,
      };
      // A terminal frame carries more than the provisional row it replaces and
      // the row's own reserve pays for it, so the append follows the durable
      // transition path. A frame the journal refuses settles the row as lost.
      await this.appendResolvedRow(base, resolved, now);
    });
  }

  private diagnosticNow(): number | null {
    if (this.diagnosticSink === undefined) return null;
    try {
      const sample = this.monotonicNow();
      return Number.isFinite(sample) ? sample : null;
    } catch {
      return null;
    }
  }

  precheckFresh(requestId: RequestId): Promise<OperationError | null> {
    return (async () => {
      this.assertOpen();
      const stamp = parseRequestIdTimestamp(requestId);
      // Syntax belongs to the caller's structural validation and to the
      // admission decision itself; the precheck never invents a refusal.
      if (stamp === null) return null;
      try {
        await this.ensureReady();
      } catch {
        // Storage failure is reported by the admission decision, never here.
        return null;
      }
      if (this.storageFailed || this.pendingRequests.has(requestId)) {
        return null;
      }
      const now = this.retryTimestamp();
      // A retained record resolves before any request-ID age check.
      const existing = this.records.get(requestId);
      if (existing !== undefined && this.isRetained(existing, now)) {
        return null;
      }
      return this.requestIdAgeRefusal(stamp, now);
    })();
  }

  lookup(requestId: RequestId): Promise<AdmissionRecord | null> {
    return (async () => {
      this.assertOpen();
      await this.ensureReady();
      if (this.pendingRequests.has(requestId)) {
        throw this.pendingError();
      }
      const record = this.published.records.get(requestId);
      if (record === undefined) {
        return null;
      }
      if (!this.isRetained(record, this.retryTimestamp())) return null;
      const result = clone(record);
      // Older journal entries have the same identity fields but predate the
      // returned handle. Derive it without changing or replaying the record.
      if (result.lookup.lookupKind === 'session') {
        const session = result.lookup.session;
        if (
          typeof session.hostId === 'string' &&
          typeof session.brokerInstance === 'string' &&
          typeof session.sessionId === 'string' &&
          Number.isSafeInteger(session.generation)
        ) {
          result.lookup.session = withSessionHandle(session);
        }
      }
      return result;
    })();
  }

  transition(
    expected: RecordExpectation,
    event: AdmissionEvent,
  ): Promise<TransitionDecision> {
    return this.enqueue(() => this.transitionInternal(expected, event));
  }

  /** Includes recorded kernel identities for offline ownership checks. */
  offlineRecords(): readonly AdmissionRecord[] {
    this.assertOpen();
    if (!this.offlineRecovery)
      throw new Error('the journal is not open for offline recovery');
    return [...this.records.values()].map((record) => clone(record));
  }

  recover(): Promise<AdmissionSnapshot> {
    return (async () => {
      this.assertOpen();
      await this.ensureReady();
      return this.snapshotInternal();
    })();
  }

  expire(): Promise<number> {
    return this.enqueue(async () => {
      this.assertOpen();
      if (this.storageFailed) {
        throw this.storageCause instanceof Error
          ? this.storageCause
          : new Error('admission storage is uncertain');
      }
      await this.ensureRecoveredInternal();
      return this.expireInternal();
    });
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      if (this.isClosed) {
        return;
      }
      this.isClosed = true;
      this.startTokens.clear();
      this.tokenByRequest.clear();
      await this.journal.close();
    });
  }

  private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private pendingError(): OperationError {
    return makeError(
      'INTERNAL',
      'admission',
      'admission commit is still pending',
      {
        retryable: true,
        certainty: 'uncertain',
        nextStep: 'retry lookup after the admission settles',
      },
    );
  }

  private ensureReady(): Promise<void> {
    if (this.recovered) {
      return Promise.resolve();
    }
    if (this.ready === null) {
      this.ready = this.enqueue(() => this.ensureRecoveredInternal()).catch(
        (error: unknown) => {
          this.ready = null;
          throw error;
        },
      );
    }
    return this.ready;
  }

  private buildView(): PublishedView {
    const records = new Map<RequestId, AdmissionRecord>();
    for (const [requestId, record] of this.records) {
      records.set(requestId, projectOutwardRecord(record));
    }
    return {
      records,
      reservations: Object.fromEntries(this.reservations) as ReservationPlan,
    };
  }

  private publish(): void {
    this.published = this.buildView();
  }

  private journalReserve(record: AdmissionRecord): number {
    if (record.reservationsReleased) return 0;
    const frames =
      record.phase === 'admitted' ? 3 : record.phase === 'started' ? 2 : 1;
    return frames * this.journal.maximumFrameBytes;
  }

  private retain(record: AdmissionRecord): void {
    const previous = this.records.get(record.requestId);
    this.reservedJournalBytes +=
      this.journalReserve(record) -
      (previous === undefined ? 0 : this.journalReserve(previous));
    this.records.set(record.requestId, record);
  }

  private verifyFutureFrames(record: AdmissionRecord): void {
    const bound = Number.MAX_SAFE_INTEGER;
    const projected = { ...record, version: bound };
    this.journal.measurePut(projected, bound);
    if (record.reservationsReleased) return;
    this.journal.measurePut(
      {
        ...projected,
        reservationsReleased: true,
        lifecycleResolvedAt: bound,
      },
      bound,
    );
    if (record.phase === 'admitted' || record.phase === 'started') {
      // Frame-size measurement only: the reason changes no measured byte count.
      const lost = { ...projectLostRecord(record, 'unknown'), version: bound };
      this.journal.measurePut(lost, bound);
      this.journal.measurePut(
        {
          ...lost,
          reservationsReleased: true,
          lifecycleResolvedAt: bound,
        },
        bound,
      );
    }
  }

  private hasJournalRoom(frameBytes = 0, additionalReserve = 0): boolean {
    return (
      frameBytes + additionalReserve <=
      this.journal.journalLimit -
        this.journal.fileBytes -
        this.reservedJournalBytes
    );
  }

  private assertOpen(): void {
    if (this.isClosed) {
      throw new Error('admission service is closed');
    }
  }

  private async admitOrResolveInternal(
    candidate: AdmissionCandidate,
  ): Promise<AdmissionDecision> {
    try {
      await this.ensureRecoveredInternal();
    } catch (error) {
      this.markStorageFailure(error);
      return {
        kind: 'uncertain',
        record: null,
        error: this.storageError('admission', error),
      };
    }
    if (this.storageFailed) {
      return {
        kind: 'uncertain',
        record: null,
        error: this.storageError('admission', this.storageCause),
      };
    }

    const normalized = normalizeCandidate(candidate);
    if (!normalized.ok) {
      return { kind: 'rejected', error: normalized.error };
    }
    const value = normalized.value;
    const now = this.retryTimestamp();
    const existing = this.records.get(value.requestId);
    // PRC-01: a provisional row from this same start is superseded in place by
    // the full admission, never treated as a duplicate and never doubled.
    const provisional =
      existing !== undefined && existing.provisional === true ? existing : null;
    if (provisional !== null && !sameIdentity(provisional, value)) {
      return {
        kind: 'rejected',
        error: makeError(
          'REQUEST_CONFLICT',
          'admission',
          'requestId was already admitted with different canonical parameters',
        ),
      };
    }

    if (
      existing !== undefined &&
      provisional === null &&
      this.isRetained(existing, now)
    ) {
      if (!sameIdentity(existing, value)) {
        return {
          kind: 'rejected',
          error: makeError(
            'REQUEST_CONFLICT',
            'admission',
            'requestId was already admitted with different canonical parameters',
          ),
        };
      }
      return { kind: 'retained', record: clone(existing) };
    }
    if (existing !== undefined && provisional === null) {
      this.records.delete(existing.requestId);
    }

    const drainRefusal = this.drainAdmission?.refuseFresh(value.requestId);
    if (drainRefusal != null) return { kind: 'rejected', error: drainRefusal };

    const ageRefusal = this.requestIdAgeRefusal(value.requestIdTimestamp, now);
    if (ageRefusal !== null) return { kind: 'rejected', error: ageRefusal };

    this.pruneExpiredMemory(now);
    if (this.records.size >= this.maxRecords) {
      return {
        kind: 'rejected',
        error: makeError(
          'CAPACITY_EXCEEDED',
          'admission',
          'retained admission record cap is reached',
          { dimension: 'records', scope: 'global' },
        ),
      };
    }
    if (
      value.kind === 'session' &&
      this.restartSessions.size > 0 &&
      now >= this.nextRestartCheck
    ) {
      this.nextRestartCheck = now + RESTART_RECHECK_MS;
      try {
        await this.reconcileRestartSessions(false);
      } catch (error) {
        this.markStorageFailure(error);
        return {
          kind: 'uncertain',
          record: null,
          error: this.storageError('admission', error),
        };
      }
    }
    const capacityError = this.checkReservations(value.reservations);
    if (capacityError !== null) {
      const recovery =
        value.kind === 'session' && capacityError.retryable
          ? this.restartSessionCapacity()
          : null;
      if (recovery?.nextStep != null) {
        capacityError.nextStep = recovery.nextStep;
        if (recovery.retryAfterMs !== null)
          capacityError.retryAfterMs = recovery.retryAfterMs;
      }
      return { kind: 'rejected', error: capacityError };
    }

    const record: AdmissionRecord = {
      requestId: value.requestId,
      kind: value.kind,
      canonicalHash: value.canonicalHash,
      owner: value.owner,
      workerIncarnation: value.workerIncarnation,
      configVersion: value.configVersion,
      lookup: value.lookup,
      reservations: value.reservations,
      version: provisional === null ? 1 : provisional.version + 1,
      phase: 'admitted',
      ...(value.kind === 'session'
        ? { sessionRecovery: 'never-dispatched' }
        : {}),
      requestIdTimestamp: value.requestIdTimestamp,
      admittedAt: now,
      lifecycleResolvedAt: null,
      reservationsReleased: false,
    };

    let frameBytes: number;
    try {
      this.verifyFutureFrames(record);
      frameBytes = this.journal.measurePut(record, now);
    } catch (error) {
      const rejection = this.journalRejection(error, 'admission');
      if (rejection !== null) {
        return { kind: 'rejected', error: rejection };
      }
      throw error;
    }
    const reserve = this.journalReserve(record);
    if (!this.hasJournalRoom(frameBytes, reserve))
      await this.maybeCompact(true);
    if (!this.hasJournalRoom(frameBytes, reserve)) {
      return {
        kind: 'rejected',
        error: makeError(
          'CAPACITY_EXCEEDED',
          'admission',
          'ordinary journal capacity including reserved control space is exhausted',
          { dimension: 'journal-bytes', scope: 'global' },
        ),
      };
    }

    this.pendingRequests.add(record.requestId);

    try {
      await this.journal.appendPut(record, now);
    } catch (error) {
      const rejection = this.journalRejection(error, 'admission');
      if (rejection !== null) {
        this.pendingRequests.delete(record.requestId);
        return { kind: 'rejected', error: rejection };
      }
      this.markStorageFailure(error);
      const evidence: AdmissionRecord = {
        ...record,
        phase: 'lost',
        lookup: projectLostLookup(record.lookup, 'unknown'),
      };
      this.pendingRequests.delete(record.requestId);
      this.retain(evidence);
      this.addReservations(record.reservations);
      this.publish();
      try {
        await this.journal.writeUncertain(evidence);
      } catch {
        this.warning =
          'uncertain admission evidence could not be persisted; a crashed process may not retain it';
      }
      return {
        kind: 'uncertain',
        record: clone(evidence),
        error: this.storageError('admission', error),
      };
    }

    this.pendingRequests.delete(record.requestId);
    this.retain(record);
    this.addReservations(record.reservations);
    const startToken = randomBytes(16).toString('hex');
    this.startTokens.set(startToken, record.requestId);
    this.tokenByRequest.set(record.requestId, startToken);
    this.publish();
    await this.maybeCompact();
    return { kind: 'committed', record: clone(record), startToken };
  }

  private async transitionInternal(
    expected: RecordExpectation,
    event: AdmissionEvent,
  ): Promise<TransitionDecision> {
    try {
      await this.ensureRecoveredInternal();
    } catch (error) {
      this.markStorageFailure(error);
      return {
        kind: 'uncertain',
        record: null,
        error: this.storageError('running', error),
      };
    }
    if (this.storageFailed) {
      return {
        kind: 'uncertain',
        record: null,
        error: this.storageError('running', this.storageCause),
      };
    }

    const normalizedExpected = normalizeExpectation(expected);
    if (normalizedExpected === null) {
      return {
        kind: 'rejected',
        error: makeError(
          'ARGUMENT_INVALID',
          'running',
          'record expectation is invalid',
        ),
      };
    }
    const normalizedEvent = normalizeEvent(event);
    if (normalizedEvent === null) {
      return {
        kind: 'rejected',
        error: makeError('ARGUMENT_INVALID', 'running', 'event is invalid'),
      };
    }
    const expectation = normalizedExpected;
    const record = this.records.get(expectation.requestId);
    const now = this.retryTimestamp();
    if (record === undefined) {
      return {
        kind: 'rejected',
        error: makeError(
          'OPERATION_UNKNOWN',
          'running',
          'no admission record exists for this requestId',
        ),
      };
    }
    if (!this.isRetained(record, now)) {
      return {
        kind: 'rejected',
        error: makeError(
          'REQUEST_EXPIRED',
          'running',
          'the retained admission record has expired',
        ),
      };
    }
    if (expectation.version !== record.version) {
      return {
        kind: 'rejected',
        error: makeError(
          'REQUEST_CONFLICT',
          'running',
          'record version does not match the expected version',
        ),
      };
    }
    if (!sameOwner(expectation.owner, record.owner)) {
      return {
        kind: 'rejected',
        error: makeError(
          'OPERATION_NOT_OWNED',
          'running',
          'record owner does not match the captured owner',
        ),
      };
    }
    if (expectation.workerIncarnation !== record.workerIncarnation) {
      return {
        kind: 'rejected',
        error: makeError(
          'NATIVE_HANDLE_STALE',
          'running',
          'record worker incarnation does not match the captured value',
          {
            nextStep:
              'inspect retained results; do not dispatch new work for the old incarnation',
          },
        ),
      };
    }
    if (normalizedEvent.lookup.lookupKind !== record.kind) {
      return {
        kind: 'rejected',
        error: makeError(
          'ARGUMENT_INVALID',
          'running',
          'event lookup kind must match the admission kind',
        ),
      };
    }

    let updated: AdmissionRecord;
    if (normalizedEvent.kind === 'dispatch') {
      if (record.phase !== 'admitted') {
        return {
          kind: 'rejected',
          error: makeError(
            'REQUEST_CONFLICT',
            'running',
            'dispatch requires an admitted record',
          ),
        };
      }
      if (
        this.startTokens.get(normalizedEvent.startToken) !== record.requestId
      ) {
        return {
          kind: 'rejected',
          error: makeError(
            'REQUEST_CONFLICT',
            'running',
            'start token is not valid for this record',
          ),
        };
      }
      updated = {
        ...record,
        phase: 'started',
        version: record.version + 1,
        lookup: normalizedEvent.lookup,
      };
      // A kernel may start only after this durable session dispatch.
      if (record.kind === 'session') delete updated.sessionRecovery;
      if (normalizedEvent.trackSessionKernels === true)
        updated.sessionKernels = [];
    } else if (normalizedEvent.kind === 'session-kernel') {
      if (
        record.phase !== 'started' ||
        record.lookup.lookupKind !== 'session' ||
        normalizedEvent.lookup.lookupKind !== 'session' ||
        sessionScope(record.lookup.session) !==
          sessionScope(normalizedEvent.lookup.session)
      ) {
        return {
          kind: 'rejected',
          error: makeError(
            'REQUEST_CONFLICT',
            'running',
            'a kernel requires a started session',
          ),
        };
      }
      if (record.sessionKernels === undefined) {
        // Once proof has been lost, another launch cannot restore it.
        return { kind: 'committed', record: clone(record) };
      }
      const kernelExited = this.kernelExitObserver();
      const kernels = record.sessionKernels.filter(
        (identity) => !kernelExited(identity),
      );
      if (normalizedEvent.identity !== null)
        kernels.push(normalizedEvent.identity);
      if (kernels.length > MAX_SESSION_KERNELS) {
        return {
          kind: 'rejected',
          error: makeError(
            'CAPACITY_EXCEEDED',
            'running',
            'previous kernel exits remain unproved',
            {
              dimension: 'session.kernels',
              nextStep: `Call session_close, then open a new session once cleanup is proved. If the new session also reaches this limit, ask the installation operator to check why kernel exits cannot be proved. ${RESTART_SESSION_ADVICE}`,
            },
          ),
        };
      }
      updated = {
        ...record,
        version: record.version + 1,
        lookup: normalizedEvent.lookup,
      };
      if (normalizedEvent.identity === null) delete updated.sessionKernels;
      else updated.sessionKernels = kernels;
    } else if (normalizedEvent.kind === 'terminal') {
      if (record.phase !== 'admitted' && record.phase !== 'started') {
        return {
          kind: 'rejected',
          error: makeError(
            'REQUEST_CONFLICT',
            'running',
            'terminal requires an admitted or started record',
          ),
        };
      }
      updated = {
        ...record,
        phase: 'terminal',
        version: record.version + 1,
        lookup: normalizedEvent.lookup,
        ...(normalizedEvent.sessionCleanupProved
          ? { sessionRecovery: 'cleanup-proved' }
          : {}),
      };
    } else if (normalizedEvent.kind === 'lost') {
      if (record.phase !== 'admitted' && record.phase !== 'started') {
        return {
          kind: 'rejected',
          error: makeError(
            'REQUEST_CONFLICT',
            'running',
            'lost requires an admitted or started record',
          ),
        };
      }
      updated = {
        ...record,
        phase: 'lost',
        version: record.version + 1,
        lookup: normalizedEvent.lookup,
        lostReason: 'unknown',
      };
    } else {
      if (record.phase !== 'terminal' && record.phase !== 'lost') {
        return {
          kind: 'rejected',
          error: makeError(
            'REQUEST_CONFLICT',
            'cleanup',
            'resolve requires a terminal or lost record',
          ),
        };
      }
      if (record.reservationsReleased) {
        return {
          kind: 'rejected',
          error: makeError(
            'REQUEST_CONFLICT',
            'cleanup',
            'reservations were already released for this record',
          ),
        };
      }
      updated = {
        ...record,
        version: record.version + 1,
        lookup: normalizedEvent.lookup,
        lifecycleResolvedAt: now,
        reservationsReleased: true,
      };
      delete updated.sessionKernels;
    }

    try {
      this.verifyFutureFrames(updated);
      if (normalizedEvent.kind === 'session-kernel') {
        const bytes = this.journal.measurePut(updated, now);
        if (!this.hasJournalRoom(bytes)) await this.maybeCompact(true);
        if (!this.hasJournalRoom(bytes)) {
          return {
            kind: 'rejected',
            error: makeError(
              'CAPACITY_EXCEEDED',
              'running',
              'the journal cannot record another kernel identity',
              { dimension: 'journal-bytes', retryable: true },
            ),
          };
        }
      }
    } catch (error) {
      const rejection = this.journalRejection(error, 'running');
      if (rejection !== null) {
        await this.compactAfterRefusedFrame();
        return { kind: 'rejected', error: rejection };
      }
      throw error;
    }
    this.pendingRequests.add(record.requestId);

    try {
      await this.journal.appendPut(updated, now);
    } catch (error) {
      const rejection = this.journalRejection(error, 'running');
      if (rejection !== null) {
        this.pendingRequests.delete(record.requestId);
        await this.compactAfterRefusedFrame();
        return { kind: 'rejected', error: rejection };
      }
      this.markStorageFailure(error);
      // A journal failure in this process says nothing about a restart.
      const evidence = projectLostRecord(record, 'unknown');
      this.pendingRequests.delete(record.requestId);
      this.retain(evidence);
      this.publish();
      return {
        kind: 'uncertain',
        record: clone(evidence),
        error: this.storageError('running', error),
      };
    }

    this.pendingRequests.delete(record.requestId);
    this.retain(updated);
    if (normalizedEvent.kind === 'dispatch') {
      this.startTokens.delete(normalizedEvent.startToken);
      this.tokenByRequest.delete(updated.requestId);
    } else {
      this.revokeStartToken(updated.requestId);
      if (normalizedEvent.kind === 'resolve') {
        this.releaseReservations(record.reservations);
        try {
          await this.journal.clearUncertain(updated.requestId);
        } catch {
          this.warning =
            'uncertainty marker cleanup failed; the durable journal record remains authoritative';
        }
      }
    }
    if (updated.reservationsReleased) {
      this.restartSessions.delete(updated.requestId);
    } else if (
      updated.phase === 'lost' &&
      updated.sessionRecovery === 'never-dispatched'
    ) {
      this.restartSessions.add(updated.requestId);
    }
    this.publish();
    await this.maybeCompact();
    return { kind: 'committed', record: clone(updated) };
  }

  private async ensureRecoveredInternal(): Promise<void> {
    if (this.recovered) {
      return;
    }
    for (const record of this.records.values()) this.verifyFutureFrames(record);
    if (!this.hasJournalRoom()) {
      await this.maybeCompact(true);
      if (!this.hasJournalRoom()) {
        throw new JournalError(
          'journal-too-large',
          'journal bounds cannot fund retained lifecycle transitions',
        );
      }
    }
    for (const record of this.records.values()) {
      if (record.kind === 'session' && !record.reservationsReleased) {
        this.restartSessions.add(record.requestId);
      }
    }
    await this.reconcileRestartSessions(true);
    this.recovered = true;
    this.publish();
    await this.maybeCompact();
  }

  private kernelExitObserver(): (identity: SessionKernelIdentity) => boolean {
    let observer: ((identity: SessionKernelIdentity) => boolean) | undefined;
    return (identity) => {
      try {
        observer ??= this.observeSessionKernelExits();
        return observer(identity) === true;
      } catch {
        observer = () => false;
        return false;
      }
    };
  }

  sessionCapacityDetails(key: string) {
    const restart = this.restartSessionCapacity();
    return {
      used: this.published.reservations[key] ?? 0,
      restartHeld: restart.held,
      restartNextStep: restart.nextStep,
      restartRetryAfterMs: restart.retryAfterMs,
    };
  }

  restartSessionCapacity(): {
    held: number;
    missingProof: number;
    nextStep: string | null;
    retryAfterMs: number | null;
  } {
    let held = 0;
    let missingProof = 0;
    for (const id of this.restartSessions) {
      const record = this.records.get(id);
      if (record === undefined || record.reservationsReleased) continue;
      held += 1;
      if (
        record.sessionKernels === undefined &&
        record.sessionRecovery === undefined
      )
        missingProof += 1;
    }
    return {
      held,
      missingProof,
      nextStep: held === 0 ? null : RESTART_SESSION_ADVICE,
      retryAfterMs:
        held === 0
          ? null
          : Math.max(0, this.nextRestartCheck - this.retryTimestamp()),
    };
  }

  private async reconcileRestartSessions(startup: boolean): Promise<void> {
    const now = this.retryTimestamp();
    const cleanSessions = new Map<string, number>();
    const releasableSessions = new Map<RequestId, string>();
    const kernelExited = this.kernelExitObserver();
    if (startup) {
      for (const record of this.records.values()) {
        if (
          record.sessionRecovery === 'cleanup-proved' &&
          record.phase === 'terminal' &&
          record.lookup.lookupKind === 'session' &&
          record.lookup.session.state === 'closed'
        ) {
          const session = record.lookup.session;
          cleanSessions.set(sessionScope(session), session.generation);
        }
      }
    }
    for (const requestId of this.restartSessions) {
      const record = this.records.get(requestId);
      if (record?.lookup.lookupKind !== 'session') continue;
      const session = record.lookup.session;
      const scope = sessionScope(session);
      if (
        record.sessionRecovery === 'cleanup-proved' &&
        record.phase === 'terminal' &&
        session.state === 'closed'
      ) {
        cleanSessions.set(scope, session.generation);
        releasableSessions.set(requestId, scope);
      } else if (
        record.sessionRecovery === 'never-dispatched' &&
        (record.phase === 'admitted' ||
          record.phase === 'terminal' ||
          record.phase === 'lost')
      ) {
        releasableSessions.set(requestId, scope);
      } else if (record.sessionKernels?.every(kernelExited)) {
        // The inventory covers every initialized kernel in this session,
        // including predecessors that survived reset.
        cleanSessions.set(scope, Number.MAX_SAFE_INTEGER);
        releasableSessions.set(requestId, scope);
      }
    }
    if (!startup && releasableSessions.size === 0) return;
    const records = [...this.records.values()];
    const resolvedEvaluations = new Set<RequestId>();
    const unresolvedSessions = new Set<string>();
    for (const record of records) {
      if (record.owner === null || record.reservationsReleased) continue;
      const scope = sessionScope(record.owner);
      const cleanGeneration = cleanSessions.get(scope);
      if (
        record.kind === 'evaluation' &&
        ((startup && record.phase === 'admitted') ||
          (cleanGeneration !== undefined &&
            record.owner.generation <= cleanGeneration))
      ) {
        resolvedEvaluations.add(record.requestId);
      } else {
        unresolvedSessions.add(scope);
      }
    }
    // Settle dependent evaluations first. If interrupted here, a successor
    // still has the session record and identities needed to finish recovery.
    const changes = [...resolvedEvaluations];
    for (const record of records) {
      if (
        !resolvedEvaluations.has(record.requestId) &&
        ((startup &&
          (record.phase === 'admitted' || record.phase === 'started')) ||
          releasableSessions.has(record.requestId))
      )
        changes.push(record.requestId);
    }
    for (const id of changes) {
      const record = this.records.get(id)!;
      if (record.reservationsReleased) continue;
      const scope = releasableSessions.get(id);
      const release =
        resolvedEvaluations.has(id) ||
        (scope !== undefined && !unresolvedSessions.has(scope));
      const interrupted =
        startup && (record.phase === 'admitted' || record.phase === 'started');
      if (!interrupted && !release) continue;
      const final = interrupted
        ? projectLostRecord(record, 'broker-restart')
        : { ...record, version: record.version + 1 };
      if (release) {
        final.lifecycleResolvedAt = now;
        final.reservationsReleased = true;
        delete final.sessionKernels;
      }
      this.pendingRequests.add(id);
      try {
        await this.journal.appendPut(final, now);
      } finally {
        this.pendingRequests.delete(id);
      }
      this.retain(final);
      if (release) {
        this.releaseReservations(record.reservations);
        this.restartSessions.delete(id);
      }
    }
    if (!startup && changes.length > 0) this.publish();
  }

  private async expireInternal(): Promise<number> {
    const now = this.retryTimestamp();
    const expired: RequestId[] = [];
    for (const [requestId, record] of this.records) {
      if (this.isExpired(record, now)) {
        expired.push(requestId);
      }
    }
    if (expired.length === 0) {
      return 0;
    }
    for (const requestId of expired) {
      this.records.delete(requestId);
      this.revokeStartToken(requestId);
      try {
        await this.journal.clearUncertain(requestId);
      } catch {
        this.warning =
          'expired uncertainty marker cleanup failed; the marker is redundant once released';
      }
    }
    try {
      await this.journal.compact(
        [...this.records.values()],
        now,
        this.reservedJournalBytes,
      );
      this.warning = null;
    } catch {
      this.warning =
        'expired records remain in the authoritative journal until compaction succeeds';
    }
    this.publish();
    return expired.length;
  }

  private snapshotInternal(): AdmissionSnapshot {
    const now = this.retryTimestamp();
    return {
      retryTimestamp: now,
      records: [...this.published.records.values()]
        .filter((record) => this.isRetained(record, now))
        .map((record) => clone(record)),
      reservations: { ...this.published.reservations },
    };
  }

  /**
   * The request-ID age rule of a fresh admission: more than maxClockSkewMs
   * ahead of the retry timestamp is REQUEST_CLOCK_SKEW, and at or beyond the
   * retention window is REQUEST_EXPIRED. Both admitOrResolve and
   * precheckFresh apply exactly this rule.
   */
  private requestIdAgeRefusal(
    requestIdTimestamp: RetryTimestamp,
    now: RetryTimestamp,
  ): OperationError | null {
    if (requestIdTimestamp - now > this.maxClockSkewMs) {
      return makeError(
        'REQUEST_CLOCK_SKEW',
        'admission',
        'requestId timestamp is too far in the future',
        { retryable: true },
      );
    }
    if (now - requestIdTimestamp >= this.retentionMs) {
      return makeError(
        'REQUEST_EXPIRED',
        'admission',
        'requestId is at or beyond the retry-deduplication retention window',
      );
    }
    return null;
  }

  private isRetained(record: AdmissionRecord, now: RetryTimestamp): boolean {
    if (!record.reservationsReleased || record.lifecycleResolvedAt === null) {
      return true;
    }
    return (
      now <
      Math.max(record.lifecycleResolvedAt, record.requestIdTimestamp) +
        this.retentionMs
    );
  }

  private isExpired(record: AdmissionRecord, now: RetryTimestamp): boolean {
    return !this.isRetained(record, now);
  }

  private pruneExpiredMemory(now: RetryTimestamp): void {
    for (const [requestId, record] of this.records) {
      if (!this.isRetained(record, now)) {
        this.records.delete(requestId);
      }
    }
  }

  private checkReservations(plan: ReservationPlan): OperationError | null {
    for (const [key, amount] of Object.entries(plan)) {
      if (amount === 0) {
        continue;
      }
      const limit = this.capacity[key];
      if (limit === undefined) {
        return makeError(
          'CAPACITY_EXCEEDED',
          'admission',
          'no logical capacity is configured for this reservation key',
          {
            dimension: key,
            scope: 'global',
            nextStep: `Ask the installation operator to configure capacity for ${key}. io_capabilities shows the active limits.`,
          },
        );
      }
      if (amount > limit) {
        return makeError(
          'CAPACITY_EXCEEDED',
          'admission',
          'this request alone exceeds the configured capacity',
          {
            dimension: key,
            scope: 'global',
            nextStep: `Reduce the request to fit the ${key} limit reported by io_capabilities.`,
          },
        );
      }
      const used = this.reservations.get(key) ?? 0;
      if (used + amount > limit) {
        return makeError(
          'CAPACITY_EXCEEDED',
          'admission',
          'logical reservation capacity would be exceeded',
          { dimension: key, scope: 'global', retryable: true },
        );
      }
    }
    return null;
  }

  private addReservations(plan: ReservationPlan): void {
    for (const [key, amount] of Object.entries(plan)) {
      this.reservations.set(key, (this.reservations.get(key) ?? 0) + amount);
    }
  }

  private releaseReservations(plan: ReservationPlan): void {
    for (const [key, amount] of Object.entries(plan)) {
      const remaining = (this.reservations.get(key) ?? 0) - amount;
      if (remaining <= 0) {
        this.reservations.delete(key);
      } else {
        this.reservations.set(key, remaining);
      }
    }
  }

  private revokeStartToken(requestId: RequestId): void {
    const token = this.tokenByRequest.get(requestId);
    if (token !== undefined) {
      this.startTokens.delete(token);
      this.tokenByRequest.delete(requestId);
    }
  }

  private journalRejection(
    error: unknown,
    phase: OperationError['phase'],
  ): OperationError | null {
    if (!(error instanceof JournalError)) {
      return null;
    }
    if (error.code === 'frame-too-large') {
      return makeError(
        'CAPACITY_EXCEEDED',
        phase,
        'admission metadata exceeds the journal frame bound',
        { dimension: 'journal-frame', scope: 'global' },
      );
    }
    if (error.code === 'journal-too-large') {
      return makeError(
        'CAPACITY_EXCEEDED',
        phase,
        'admission journal byte budget is exhausted',
        { dimension: 'journal-bytes', scope: 'global', retryable: true },
      );
    }
    return null;
  }

  private markStorageFailure(error: unknown): void {
    this.storageFailed = true;
    this.storageCause = error;
  }

  /**
   * A refused durable frame is journal pressure, not a storage fault. Free room
   * once before the caller's bounded retry: a retry that finds the same wall is
   * a wasted attempt, and a caller that loops is worse than one that waits.
   */
  private async compactAfterRefusedFrame(): Promise<void> {
    try {
      await this.maybeCompact(true);
    } catch {
      this.warning = 'compaction after a refused durable frame failed';
    }
  }

  private storageError(
    phase: OperationError['phase'],
    cause: unknown,
  ): OperationError {
    return makeError(
      'INTERNAL',
      phase,
      'admission storage is in an uncertain state',
      {
        retryable: false,
        scope:
          cause instanceof JournalError
            ? `journal:${cause.code}`
            : 'admission-journal',
        nextStep:
          'reopen the installation journal and verify the last durable frame before admitting or transitioning work',
      },
    );
  }

  private async maybeCompact(force = false): Promise<void> {
    if (this.offlineRecovery || (!force && !this.journal.shouldCompact())) {
      return;
    }
    try {
      await this.journal.compact(
        [...this.records.values()],
        this.retryTimestamp(),
        this.reservedJournalBytes,
      );
      this.warning = null;
    } catch {
      this.warning =
        'journal compaction failed; the append log remains authoritative';
    }
  }
}

function sameIdentity(
  record: AdmissionRecord,
  candidate: NormalizedCandidate,
): boolean {
  return (
    record.kind === candidate.kind &&
    record.canonicalHash === candidate.canonicalHash &&
    record.configVersion === candidate.configVersion &&
    sameOwner(record.owner, candidate.owner)
  );
}
