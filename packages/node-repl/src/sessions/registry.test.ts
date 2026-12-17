/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolResultSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DurableAdmissionService } from '../io/admission.js';

import type {
  AdmissionCandidate,
  AdmissionDecision,
  AdmissionEvent,
  AdmissionRecord,
  AdmissionService,
  AdmissionSnapshot,
  RecordExpectation,
  TransitionDecision,
} from '../io/admission-types.js';
import { createDefaultLimits } from '../io/limits.js';
import type {
  ErrorCode,
  OperationError,
  OperationStatus,
  Owner,
  ResourceUsage,
} from '../io/types.js';
import type { NodeReplExecOutcome } from '../kernel-manager.js';
import { NodeReplSecurityPolicy } from '../security-policy.js';
import { installSessionDefaults } from './defaults.js';
import { sessionHandle } from './handles.js';
import {
  SessionRegistry,
  createSessionCapabilities,
  type KernelControl,
} from './registry.js';
import type { SessionDiagnosticsObserver } from './scheduler.js';
import { registerSessionTools } from './tools.js';
import { envelopeFromReply } from '../io/mcp-response.js';

function rejection(code: ErrorCode, message: string): OperationError {
  return { code, phase: 'admission', message, retryable: false };
}

class TestAdmission implements AdmissionService {
  readonly installationId = 'test-installation';
  private readonly records = new Map<string, AdmissionRecord>();
  private readonly tokens = new Map<string, string>();
  private clock = 1_000;

  retryTimestamp(): number {
    this.clock += 1;
    return this.clock;
  }

  async admitOrResolve(
    candidate: AdmissionCandidate,
  ): Promise<AdmissionDecision> {
    const existing = this.records.get(candidate.requestId);
    if (existing !== undefined) {
      if (existing.canonicalHash !== candidate.canonicalHash) {
        return {
          kind: 'rejected',
          error: rejection('REQUEST_CONFLICT', 'canonical parameters differ'),
        };
      }
      return { kind: 'retained', record: existing };
    }
    const record: AdmissionRecord = {
      ...candidate,
      version: 1,
      phase: 'admitted',
      requestIdTimestamp: this.retryTimestamp(),
      admittedAt: this.clock,
      lifecycleResolvedAt: null,
      reservationsReleased: false,
    };
    this.records.set(candidate.requestId, record);
    const startToken = `token:${candidate.requestId}`;
    this.tokens.set(startToken, candidate.requestId);
    return { kind: 'committed', record, startToken };
  }

  async lookup(requestId: string): Promise<AdmissionRecord | null> {
    return this.records.get(requestId) ?? null;
  }

  async transition(
    expected: RecordExpectation,
    event: AdmissionEvent,
  ): Promise<TransitionDecision> {
    const record = this.records.get(expected.requestId);
    if (record === undefined || record.version !== expected.version) {
      return {
        kind: 'rejected',
        error: rejection('REQUEST_CONFLICT', 'record version moved'),
      };
    }
    if (event.kind === 'dispatch') {
      if (this.tokens.get(event.startToken) !== expected.requestId) {
        return {
          kind: 'rejected',
          error: rejection('ARGUMENT_INVALID', 'start token is not usable'),
        };
      }
      this.tokens.delete(event.startToken);
      const next: AdmissionRecord = {
        ...record,
        phase: 'started',
        version: record.version + 1,
      };
      this.records.set(expected.requestId, next);
      return { kind: 'committed', record: next };
    }
    if (event.kind === 'terminal' || event.kind === 'lost') {
      if (record.phase !== 'admitted' && record.phase !== 'started') {
        return {
          kind: 'rejected',
          error: rejection('REQUEST_CONFLICT', 'not admitted or started'),
        };
      }
      const next: AdmissionRecord = {
        ...record,
        phase: event.kind === 'terminal' ? 'terminal' : 'lost',
        lifecycleResolvedAt: this.retryTimestamp(),
        version: record.version + 1,
      };
      this.records.set(expected.requestId, next);
      return { kind: 'committed', record: next };
    }
    if (record.phase !== 'terminal' && record.phase !== 'lost') {
      return {
        kind: 'rejected',
        error: rejection('REQUEST_CONFLICT', 'resolve before terminal'),
      };
    }
    const next: AdmissionRecord = {
      ...record,
      reservationsReleased: true,
      version: record.version + 1,
    };
    this.records.set(expected.requestId, next);
    return { kind: 'committed', record: next };
  }

  async recover(): Promise<AdmissionSnapshot> {
    return {
      retryTimestamp: this.clock,
      records: [...this.records.values()],
      reservations: {},
    };
  }

  async expire(): Promise<number> {
    return 0;
  }

  async close(): Promise<void> {
    return undefined;
  }
}

function outcome(status: NodeReplExecOutcome['status']): NodeReplExecOutcome {
  return {
    status,
    events: [],
    rawTextTruncated: false,
    imagesDropped: 0,
    ...(status === 'ok'
      ? {}
      : { error: { name: 'Error', message: 'development error' } }),
    stats: {
      durationMs: 1,
      generation: 1,
      pid: null,
      droppedStaleFrames: 0,
      kernelReplaced: false,
      rawTextBytes: 0,
      stderrBytes: 0,
      imageCount: 0,
    },
  };
}

interface PendingExecution {
  resolve(value: NodeReplExecOutcome): void;
  reject(error: Error): void;
}

class TestKernel implements KernelControl {
  readonly pending: PendingExecution[] = [];
  generation = 1;
  observation: ResourceUsage | null = null;
  usageReads = 0;
  usageThrows = false;
  beforeReset?: () => Promise<void>;
  lastSignal?: AbortSignal;
  pid: number | null = null;
  cleanupState: {
    complete: boolean;
    certainty: 'proved' | 'uncertain';
    pendingProcessIds: number[];
  } = { complete: true, certainty: 'proved', pendingProcessIds: [] };
  readonly manager = {
    getKernelPid: () => this.pid,
    addModuleRoot: async (root: string) => ({ path: root, added: false }),
  };

  start(_request: { code: string; timeoutMs: number; signal?: AbortSignal }) {
    if (_request.signal !== undefined) this.lastSignal = _request.signal;
    const execution = {
      resolve: undefined as unknown as (value: NodeReplExecOutcome) => void,
      reject: undefined as unknown as (error: Error) => void,
    };
    const completion = new Promise<NodeReplExecOutcome>((resolve, reject) => {
      execution.resolve = resolve;
      execution.reject = reject;
    });
    this.pending.push(execution);
    return { completion, cancel: () => undefined };
  }

  getGeneration(): number {
    return this.generation;
  }

  usage(): ResourceUsage | null {
    this.usageReads++;
    if (this.usageThrows) throw new Error('observation unavailable');
    return this.observation;
  }

  getCleanupState() {
    return { ...this.cleanupState };
  }

  reconcileCleanup() {
    return this.getCleanupState();
  }

  async reset() {
    await this.beforeReset?.();
    this.observation = null;
    return { generation: this.generation, cleanup: this.getCleanupState() };
  }

  async close() {
    this.observation = null;
    return { generation: this.generation, cleanup: this.getCleanupState() };
  }

  settleWith(status: NodeReplExecOutcome['status']): void {
    const execution = this.pending.shift();
    execution?.resolve(outcome(status));
  }
}

const roots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-diagnostics-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeRegistry(
  diagnostics?: SessionDiagnosticsObserver,
  clock?: { now?: () => number; idleExpiryMs?: number },
  wiring?: {
    admission?: TestAdmission;
    createAdapter?: () => TestKernel;
    limits?: ReturnType<typeof createDefaultLimits>;
  },
): {
  registry: SessionRegistry;
  kernel: TestKernel;
} {
  const root = makeRoot();
  const kernel = new TestKernel();
  const registry = new SessionRegistry({
    capabilities: createSessionCapabilities(),
    admission: wiring?.admission ?? new TestAdmission(),
    hostId: 'test-host',
    brokerInstance: 'test-broker',
    limits: wiring?.limits ?? createDefaultLimits(),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    runtime: {
      homeDir: os.homedir(),
      tmpRootDir: path.join(root, 'tmp'),
      policy: NodeReplSecurityPolicy.default(),
      readableRoots: [root],
      envBaseline: { PATH: process.env['PATH'] ?? '' },
      createAdapter: wiring?.createAdapter ?? (() => kernel),
      ...(clock?.now === undefined ? {} : { now: clock.now }),
      ...(clock?.idleExpiryMs === undefined
        ? {}
        : { idleExpiryMs: clock.idleExpiryMs }),
    },
  });
  return { registry, kernel };
}

const RID_BASE = Date.now();
function rid(sequence: number): string {
  return `r1.${RID_BASE}.${sequence.toString(16).padStart(32, '0')}`;
}

async function openSession(
  registry: SessionRegistry,
  sequence: number,
): Promise<string> {
  const opened = await registry.open({
    requestId: rid(sequence),
    cwd: makeRoot(),
  });
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error('open failed');
  return sessionHandle(opened.result.sessionId, opened.result.generation, {
    hostId: opened.result.hostId,
    brokerInstance: opened.result.brokerInstance,
  });
}

function ownerOf(registry: SessionRegistry, handle: string): Owner {
  const descriptor = registry.describe(handle);
  if (descriptor === null) throw new Error('session descriptor missing');
  return {
    hostId: descriptor.hostId,
    brokerInstance: descriptor.brokerInstance,
    sessionId: descriptor.sessionId,
    generation: descriptor.generation,
  };
}

describe('S12 session execution ownership', () => {
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function connectDefaultTools(registry: SessionRegistry) {
    const server = new McpServer({ name: 'node-repl', version: '0' });
    installSessionDefaults(server, registry, () => RID_BASE, makeRoot());
    registerSessionTools(server, { registry });
    const client = new Client({ name: 's12-test', version: '0' });
    const [front, back] = InMemoryTransport.createLinkedPair();
    await server.connect(back);
    await client.connect(front);
    return {
      call: async (name: string, args: Record<string, unknown> = {}) => {
        const reply = await client.callTool(
          { name, arguments: args },
          CallToolResultSchema,
        );
        // The envelope is read back through the shared reader, exactly as a
        // client that only has the reply sees it.
        return {
          ...reply,
          structuredContent: envelopeFromReply(reply) ?? undefined,
        };
      },
      close: () => client.close(),
    };
  }

  function nextStart(kernel: TestKernel) {
    const started = barrier();
    const start = kernel.start.bind(kernel);
    vi.spyOn(kernel, 'start').mockImplementationOnce((input) => {
      const result = start(input);
      started.resolve();
      return result;
    });
    return started.promise;
  }

  it('queues default js behind an in-flight same-config reset', async () => {
    const { registry, kernel } = makeRegistry();
    const rpc = await connectDefaultTools(registry);
    const entered = barrier();
    const finishReset = barrier();
    kernel.beforeReset = async () => {
      entered.resolve();
      await finishReset.promise;
    };
    try {
      const firstStarted = nextStart(kernel);
      const first = rpc.call('js', { code: 'first' });
      await firstStarted;
      kernel.settleWith('ok');
      expect(await first).toMatchObject({ structuredContent: { ok: true } });
      const resetting = rpc.call('js_reset');
      void resetting.catch(() => undefined);
      await entered.promise;
      const nextStarted = nextStart(kernel);
      const js = rpc.call('js', { code: 'second', queueTimeoutMs: 1000 });
      const firstResult = await Promise.race([
        js,
        new Promise((resolve) => setImmediate(() => resolve('waiting'))),
      ]);
      finishReset.resolve();
      expect(firstResult).toBe('waiting');
      expect(await resetting).toMatchObject({
        structuredContent: { ok: true },
      });
      expect(await Promise.race([nextStarted.then(() => 'started'), js])).toBe(
        'started',
      );
      kernel.settleWith('ok');
      expect(await js).toMatchObject({
        structuredContent: { ok: true, result: { generation: 2 } },
      });
    } finally {
      finishReset.resolve();
      kernel.settleWith('ok');
      await rpc.close();
      await registry.dispose();
    }
  });

  it('can reuse the same adapter after a same-config reset with uncertain proof', async () => {
    const { registry, kernel } = makeRegistry();
    try {
      const handle = await openSession(registry, 1210);
      kernel.cleanupState = {
        complete: false,
        certainty: 'uncertain',
        pendingProcessIds: [],
      };
      const reset = await registry.reset(handle);
      if (!reset.ok) throw new Error(reset.error.message);
      expect(reset.result.cleanup).toMatchObject({ complete: false });
      const started = nextStart(kernel);
      const js = registry.execute(reset.result.session.handle, {
        requestId: rid(1211),
        code: 'second',
      });
      expect(await Promise.race([started.then(() => 'started'), js])).toBe(
        'started',
      );
      kernel.settleWith('ok');
      expect(await js).toMatchObject({ ok: true, result: { generation: 2 } });
    } finally {
      kernel.settleWith('ok');
      await registry.dispose();
    }
  });

  it('times out a config-change wait without admission and lets the default reopen after close', async () => {
    const old = new TestKernel();
    const next = new TestKernel();
    const admission = new TestAdmission();
    const createAdapter = vi.fn(() => next).mockReturnValueOnce(old);
    const { registry } = makeRegistry(undefined, undefined, {
      admission,
      createAdapter,
    });
    const rpc = await connectDefaultTools(registry);
    try {
      const initial = nextStart(old);
      const first = rpc.call('js', { code: 'first' });
      await initial;
      old.settleWith('ok');
      const reply = await first;
      const owner = (
        envelopeFromReply(reply) as { result: { sessionId: string } }
      ).result.sessionId;
      const listed = await registry.list();
      if (!listed.ok) throw new Error(listed.error.message);
      const handle = listed.result.sessions[0]!.handle;
      expect(listed.result.sessions[0]!.sessionId).toBe(owner);
      old.pid = 100;
      await registry.update(handle, { cwd: makeRoot() });
      old.cleanupState = {
        complete: false,
        certainty: 'uncertain',
        pendingProcessIds: [100],
      };
      await rpc.call('js_reset');
      const requestId = rid(1212);
      const refused = await rpc.call('js', {
        requestId,
        code: 'next',
        queueTimeoutMs: 25,
      });
      expect(refused).toMatchObject({
        structuredContent: {
          ok: false,
          error: {
            code: 'QUEUE_TIMEOUT',
            nextStep: expect.stringContaining('session_close'),
          },
        },
      });
      expect(await admission.lookup(requestId)).toBeNull();
      expect(createAdapter).toHaveBeenCalledOnce();
      const active = await registry.list();
      if (!active.ok) throw new Error(active.error.message);
      const closing = await rpc.call('session_close', {
        session: active.result.sessions[0]!.handle,
      });
      expect(closing).toMatchObject({
        structuredContent: {
          ok: true,
          result: { cleanup: { complete: false } },
        },
      });
      expect(await registry.reconcile()).toMatchObject({ complete: false });
      const started = nextStart(next);
      const fresh = rpc.call('js', { requestId, code: 'next' });
      expect(await Promise.race([started.then(() => 'started'), fresh])).toBe(
        'started',
      );
      next.settleWith('ok');
      expect(await fresh).toMatchObject({
        content: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining('variables are gone'),
          }),
        ]),
        structuredContent: {
          ok: true,
          result: { sessionId: expect.not.stringMatching(owner) },
        },
      });
    } finally {
      old.settleWith('ok');
      next.settleWith('ok');
      await rpc.close();
      await registry.dispose();
    }
  });

  it('does not let a conflicting MCP cancellation stop the admitted original', async () => {
    const admission = new TestAdmission();
    const admit = admission.admitOrResolve.bind(admission);
    const conflictEntered = barrier();
    const releaseConflict = barrier();
    const originalEntered = barrier();
    const requestId = rid(1201);
    vi.spyOn(admission, 'admitOrResolve').mockImplementation(
      async (candidate) => {
        if (
          candidate.requestId === requestId &&
          (await admission.lookup(requestId)) !== null
        ) {
          conflictEntered.resolve();
          await releaseConflict.promise;
        }
        return admit(candidate);
      },
    );
    const { registry, kernel } = makeRegistry(undefined, undefined, {
      admission,
    });
    const start = kernel.start.bind(kernel);
    vi.spyOn(kernel, 'start').mockImplementation((input) => {
      const launched = start(input);
      originalEntered.resolve();
      return launched;
    });
    type Handler = (
      input: { session: string; requestId: string; code: string },
      extra: { signal: AbortSignal },
    ) => Promise<CallToolResult>;
    let callJs!: Handler;
    registerSessionTools(
      {
        registerTool(name: string, _config: unknown, handler: Handler) {
          if (name === 'js') callJs = handler;
        },
      } as unknown as McpServer,
      { registry },
    );
    try {
      const session = await openSession(registry, 1200);
      const original = callJs(
        { session, requestId, code: 'original source' },
        { signal: new AbortController().signal },
      );
      await originalEntered.promise;
      const abortDuplicate = new AbortController();
      const duplicate = callJs(
        { session, requestId, code: 'conflicting source' },
        { signal: abortDuplicate.signal },
      );
      await conflictEntered.promise;
      abortDuplicate.abort();
      const originalAborted = kernel.lastSignal?.aborted;
      kernel.settleWith('ok');
      releaseConflict.resolve();
      expect(envelopeFromReply(await duplicate)).toMatchObject({
        ok: false,
        error: { code: 'REQUEST_CONFLICT' },
      });
      expect(envelopeFromReply(await original)).toMatchObject({
        ok: true,
        result: { terminal: 'succeeded' },
      });
      expect(originalAborted).toBe(false);
      expect(kernel.start).toHaveBeenCalledOnce();
    } finally {
      releaseConflict.resolve();
      kernel.settleWith('ok');
      await registry.dispose();
    }
  });

  it('keeps a retiring adapter through a config update and pending reset', async () => {
    const old = new TestKernel();
    const next = new TestKernel();
    const createAdapter = vi.fn(() => next).mockReturnValueOnce(old);
    const { registry } = makeRegistry(undefined, undefined, { createAdapter });
    try {
      const handle = await openSession(registry, 1202);
      old.pid = 100;
      expect(await registry.update(handle, { cwd: makeRoot() })).toMatchObject({
        ok: true,
        result: { configVersion: 2 },
      });
      expect(createAdapter).toHaveBeenCalledOnce();
      old.beforeReset = async () => {
        old.pid = null;
        old.cleanupState = {
          complete: false,
          certainty: 'uncertain',
          pendingProcessIds: [100],
        };
      };
      const reset = await registry.reset(handle);
      expect(reset).toMatchObject({
        ok: true,
        result: { cleanup: { complete: false, certainty: 'uncertain' } },
      });
      if (!reset.ok) throw new Error('reset failed');
      expect(createAdapter).toHaveBeenCalledOnce();
      expect(await registry.reconcile()).toMatchObject({ complete: false });
      const successor = reset.result.session.handle;
      const started = barrier();
      const start = next.start.bind(next);
      vi.spyOn(next, 'start').mockImplementation((input) => {
        const launched = start(input);
        started.resolve();
        return launched;
      });
      const executing = registry.execute(successor, {
        requestId: rid(1203),
        code: '1',
        queueTimeoutMs: 1000,
      });
      expect(
        await Promise.race([
          executing,
          started.promise.then(() => 'started'),
          new Promise((resolve) => setImmediate(() => resolve('waiting'))),
        ]),
      ).toBe('waiting');
      expect(next.pending).toHaveLength(0);
      old.cleanupState = {
        complete: true,
        certainty: 'proved',
        pendingProcessIds: [],
      };
      const dispatch = await Promise.race([
        started.promise.then(() => 'started'),
        executing,
      ]);
      expect(dispatch).toBe('started');
      expect(await registry.reconcile()).toMatchObject({ complete: true });
      expect(createAdapter).toHaveBeenCalledTimes(2);
      next.settleWith('ok');
      expect(await executing).toMatchObject({
        ok: true,
        result: { terminal: 'succeeded' },
      });
    } finally {
      old.cleanupState = {
        complete: true,
        certainty: 'proved',
        pendingProcessIds: [],
      };
      next.settleWith('ok');
      await registry.dispose();
    }
  });
});

describe('registry evaluation failure diagnostics', () => {
  it('reports one late kernel failure at the mutation boundary, not on reads', async () => {
    const errors: Array<Parameters<SessionDiagnosticsObserver['error']>[0]> =
      [];
    const observer: SessionDiagnosticsObserver = {
      timing() {
        throw new Error('not expected');
      },
      error(fact) {
        errors.push(fact);
      },
    };
    const { registry, kernel } = makeRegistry(observer);
    try {
      const handle = await openSession(registry, 1);
      const requestId = rid(2);
      const executing = registry.execute(handle, { requestId, code: '1 + 1' });

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(errors).toHaveLength(0);
      kernel.settleWith('error');

      const result = await executing;
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.terminal).toBe('failed');
      expect(errors).toHaveLength(1);
      expect(errors[0].code).toBe('INTERNAL');
      expect(errors[0].phase).toBe('running');
      expect(errors[0].requestId).toBe(requestId);
      expect(errors[0].owner?.sessionId).toBeTruthy();
      expect(errors[0].owner?.generation).toBe(1);

      await registry.status(handle, requestId);
      await registry.status(handle, requestId);
      expect(errors).toHaveLength(1);
    } finally {
      await registry.dispose();
    }
  });

  it('never lets a throwing observer affect the evaluation lifecycle', async () => {
    const throwing: SessionDiagnosticsObserver = {
      timing() {
        throw new Error('observer timing failure');
      },
      error() {
        throw new Error('observer error failure');
      },
    };
    const { registry, kernel } = makeRegistry(throwing);
    try {
      const handle = await openSession(registry, 3);
      const executing = registry.execute(handle, {
        requestId: rid(4),
        code: '2 + 2',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      kernel.settleWith('error');
      const result = await executing;
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.terminal).toBe('failed');
    } finally {
      await registry.dispose();
    }
  });

  it('does not report a successful evaluation', async () => {
    const errors: Array<Parameters<SessionDiagnosticsObserver['error']>[0]> =
      [];
    const observer: SessionDiagnosticsObserver = {
      timing() {},
      error(fact) {
        errors.push(fact);
      },
    };
    const { registry, kernel } = makeRegistry(observer);
    try {
      const handle = await openSession(registry, 5);
      const executing = registry.execute(handle, {
        requestId: rid(6),
        code: '1',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      kernel.settleWith('ok');
      const result = await executing;
      expect(result.ok).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await registry.dispose();
    }
  });
});

describe('registry owning-session expiry', () => {
  it('projects the active and refreshed expiry without renewing on read', async () => {
    let now = 1_000_000;
    const { registry } = makeRegistry(undefined, {
      now: () => now,
      idleExpiryMs: 60_000,
    });
    try {
      const handle = await openSession(registry, 20);
      const owner = ownerOf(registry, handle);
      expect(registry.describeOwner(owner)?.expiresAt).toBe(
        new Date(1_060_000).toISOString(),
      );
      now += 5_000;
      const updated = await registry.update(handle, {});
      expect(updated.ok).toBe(true);
      // Advance again so a renewing read would record a later expiry.
      now += 5_000;
      expect(registry.describeOwner(owner)?.expiresAt).toBe(
        new Date(1_065_000).toISOString(),
      );
      now += 5_000;
      expect(registry.describeOwner(owner)?.expiresAt).toBe(
        new Date(1_065_000).toISOString(),
      );
    } finally {
      await registry.dispose();
    }
  });

  it('returns null for a closed session and a stale generation', async () => {
    const { registry } = makeRegistry();
    try {
      const handle = await openSession(registry, 21);
      const owner = ownerOf(registry, handle);
      expect(registry.describeOwner(owner)?.expiresAt).not.toBeNull();
      const reset = await registry.reset(handle);
      expect(reset.ok).toBe(true);
      if (!reset.ok) return;
      expect(registry.describeOwner(owner)).toBeNull();
      const next: Owner = {
        hostId: reset.result.session.hostId,
        brokerInstance: reset.result.session.brokerInstance,
        sessionId: reset.result.session.sessionId,
        generation: reset.result.session.generation,
      };
      expect(registry.describeOwner(next)?.expiresAt).not.toBeNull();
      const closed = await registry.close(reset.result.session.handle);
      expect(closed.ok).toBe(true);
      expect(registry.describeOwner(next)).toBeNull();
    } finally {
      await registry.dispose();
    }
  });

  it('never reports proved cleanup certainty while completion is false', async () => {
    const { registry, kernel } = makeRegistry();
    try {
      const handle = await openSession(registry, 23);
      kernel.cleanupState = {
        complete: false,
        certainty: 'proved',
        pendingProcessIds: [],
      };
      const reset = await registry.reset(handle);
      expect(reset.ok).toBe(true);
      if (!reset.ok) return;
      expect(reset.result.cleanup.complete).toBe(false);
      expect(reset.result.cleanup.certainty).toBe('uncertain');
      expect(reset.result.cleanup.scope).toBeNull();
      const closed = await registry.close(reset.result.session.handle);
      expect(closed.ok).toBe(true);
      if (!closed.ok) return;
      expect(closed.result.cleanup.complete).toBe(false);
      expect(closed.result.cleanup.certainty).toBe('uncertain');
    } finally {
      await registry.dispose();
    }
  });

  it('returns null for an unknown or foreign owner', async () => {
    const { registry } = makeRegistry();
    try {
      const handle = await openSession(registry, 22);
      const owner = ownerOf(registry, handle);
      expect(
        registry.describeOwner({
          ...owner,
          sessionId: 's-11111111-1111-1111-1111-111111111111',
        }),
      ).toBeNull();
      expect(
        registry.describeOwner({ ...owner, hostId: 'other-host' }),
      ).toBeNull();
      expect(
        registry.describeOwner({ ...owner, brokerInstance: 'other-broker' }),
      ).toBeNull();
    } finally {
      await registry.dispose();
    }
  });

  it('logs implicit transport cleanup with the wrong key and preserves the session', async () => {
    const { registry } = makeRegistry();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const opened = await registry.open(
        { requestId: rid(232), cwd: os.tmpdir() },
        { clientKey: 'owner', implicit: true },
      );
      if (!opened.ok) throw new Error('Could not open the fixture session');
      const { handle } = opened.result;
      expect(registry.closeImplicit(handle, 'different-key')).toBeNull();
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        '[node-repl] Skipped transport cleanup: implicit session ownership did not match.',
      );
      expect(registry.liveDescriptor(handle)?.state).toBe('open');
      expect(await registry.closeImplicit(handle, 'owner')).toMatchObject({
        ok: true,
      });
    } finally {
      warning.mockRestore();
      await registry.dispose();
    }
  });

  it.each(['open', 'capacity snapshot'])(
    'settles due expiry before %s reads capacity',
    async (probe) => {
      let now = 2_000_000;
      const limits = createDefaultLimits();
      limits.sessions.maxAdmitted = 1;
      const { registry } = makeRegistry(
        undefined,
        { now: () => now, idleExpiryMs: 60_000 },
        { limits },
      );
      try {
        await openSession(registry, 230);
        const request = { requestId: rid(231), cwd: os.tmpdir() };
        const full = await registry.open(request);
        expect(full).toMatchObject({
          ok: false,
          error: { code: 'CAPACITY_EXCEEDED', retryAfterMs: 60_000 },
        });
        now += 60_000;
        if (probe === 'capacity snapshot')
          expect(await registry.capacitySnapshot()).toEqual({
            used: 0,
            limit: 1,
            free: 1,
            oldestExpiryAt: null,
          });
        expect(await registry.open(request)).toMatchObject({ ok: true });
      } finally {
        await registry.dispose();
      }
    },
  );

  it('retains the recorded expiry for an expired but not closed session', async () => {
    let now = 2_000_000;
    const { registry } = makeRegistry(undefined, {
      now: () => now,
      idleExpiryMs: 60_000,
    });
    try {
      const handle = await openSession(registry, 23);
      const owner = ownerOf(registry, handle);
      now += 61_000;
      const listed = await registry.list();
      expect(listed.ok).toBe(true);
      const expired = registry.describeOwner(owner);
      expect(expired?.state).toBe('expired');
      expect(expired?.expiresAt).toBe(new Date(2_060_000).toISOString());
    } finally {
      await registry.dispose();
    }
  });
});

describe('registry cached kernel usage', () => {
  const empty = { rssBytes: null, cpuMs: null, openHandles: null };

  it('publishes detached cached observations without dispatch or activity renewal', async () => {
    let now = 3_000_000;
    const { registry, kernel } = makeRegistry(undefined, { now: () => now });
    try {
      const handle = await openSession(registry, 30);
      const before = registry.describe(handle)!;
      expect(before.usage).toEqual(empty);
      kernel.observation = { rssBytes: 123456, cpuMs: 17, openHandles: null };
      now += 1000;
      const view = registry.describe(handle)!;
      expect(view.usage).toEqual(kernel.observation);
      view.usage.rssBytes = 0;
      expect(kernel.observation.rssBytes).toBe(123456);
      const listed = await registry.list();
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error('list failed');
      expect(listed.result.sessions[0].usage).toEqual(kernel.observation);
      expect(registry.describe(handle)?.lastActivityAt).toBe(
        before.lastActivityAt,
      );
      expect(before.lastActivityAt).toBe(new Date(3_000_000).toISOString());
      expect(before.protocolVersion).toBe('1.0');
      expect(registry.describe(handle)?.expiresAt).toBe(before.expiresAt);
      expect(kernel.pending).toHaveLength(0);
    } finally {
      await registry.dispose();
    }
  });

  it('hides a predecessor sample while reset is held and exposes only successor observations', async () => {
    const { registry, kernel } = makeRegistry();
    let releaseReset!: () => void;
    let enteredReset!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseReset = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enteredReset = resolve;
    });
    kernel.beforeReset = async () => {
      enteredReset();
      await held;
    };
    try {
      const handle = await openSession(registry, 31);
      kernel.observation = { rssBytes: 100, cpuMs: 20, openHandles: null };
      expect(registry.describe(handle)?.usage).toEqual(kernel.observation);
      const resetting = registry.reset(handle);
      await entered;
      const reads = kernel.usageReads;
      const during = await registry.list();
      expect(during.ok).toBe(true);
      if (!during.ok) throw new Error('list failed');
      expect(during.result.sessions[0].generation).toBe(2);
      expect(during.result.sessions[0].usage).toEqual(empty);
      expect(kernel.usageReads).toBe(reads);
      expect(kernel.observation?.cpuMs).toBe(20);
      releaseReset();
      const reset = await resetting;
      expect(reset.ok).toBe(true);
      if (!reset.ok) throw new Error('reset failed');
      expect(reset.result.session.usage).toEqual(empty);
      const nextHandle = reset.result.session.handle;
      const executing = registry.execute(nextHandle, {
        requestId: rid(32),
        code: '1',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(kernel.pending).toHaveLength(1);
      kernel.observation = { rssBytes: 200, cpuMs: 1, openHandles: null };
      kernel.settleWith('ok');
      expect((await executing).ok).toBe(true);
      expect(registry.describe(nextHandle)?.usage).toEqual(kernel.observation);
      const closed = await registry.close(nextHandle);
      expect(closed.ok).toBe(true);
      expect(registry.describe(nextHandle)?.usage).toEqual(empty);
    } finally {
      releaseReset();
      await registry.dispose();
    }
  });

  it('omits failed or malformed optional observations without failing a descriptor', async () => {
    const { registry, kernel } = makeRegistry();
    try {
      const handle = await openSession(registry, 33);
      kernel.usageThrows = true;
      expect(registry.describe(handle)?.usage).toEqual(empty);
      kernel.usageThrows = false;
      for (const observation of [
        { rssBytes: NaN, cpuMs: 1, openHandles: null },
        { rssBytes: 1, cpuMs: -1, openHandles: null },
        { rssBytes: 1, cpuMs: 1, openHandles: 3 },
      ]) {
        kernel.observation = observation;
        expect(registry.describe(handle)?.usage).toEqual(empty);
      }
      kernel.observation = { rssBytes: 0, cpuMs: 0, openHandles: null };
      expect(registry.describe(handle)?.usage).toEqual(kernel.observation);
      expect(kernel.pending).toHaveLength(0);
    } finally {
      await registry.dispose();
    }
  });
});

it('describes the broker, kernel and native backend surfaces', async () => {
  const { registry } = makeRegistry();
  try {
    const handle = await openSession(registry, 900);
    const descriptor = registry.describe(handle);
    if (descriptor === null) throw new Error('session descriptor missing');
    expect(descriptor.backend.broker).toEqual({
      kind: 'typescript',
      version: descriptor.limits.protocolVersion,
    });
    expect(descriptor.backend.kernel).toEqual({
      kind: 'node-persistent',
      nodeVersion: process.version,
    });
    expect(descriptor.backend.native).toEqual({
      kind: 'node-reference',
      version: 'none',
      workerIncarnation: null,
      cleanupScope: null,
    });
  } finally {
    await registry.dispose();
  }
});

it('reports the named cwd and keeps two names for one directory distinct', async () => {
  const { registry } = makeRegistry();
  const target = makeRoot();
  const holder = makeRoot();
  const alias = path.join(holder, 'alias');
  fs.symlinkSync(
    target,
    alias,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  try {
    const named = await registry.open({ requestId: rid(910), cwd: alias });
    expect(named.ok).toBe(true);
    if (!named.ok) return;
    expect(named.result.cwd).toBe(alias);
    const direct = await registry.open({ requestId: rid(911), cwd: target });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.result.cwd).toBe(target);
    expect(direct.result.sessionId).not.toBe(named.result.sessionId);
  } finally {
    await registry.dispose();
    if (process.platform === 'win32') fs.rmdirSync(alias);
    else fs.unlinkSync(alias);
  }
});

describe('broker restart session capacity', () => {
  async function broker(
    directory: string,
    brokerInstance: string,
    beforeSync?: () => void,
  ) {
    const admission = await DurableAdmissionService.open({
      directory,
      capacity: { session: 1, evaluation: 1, operation: 1 },
      ...(beforeSync === undefined ? {} : { beforeSync }),
    });
    const kernel = new TestKernel();
    const registry = new SessionRegistry({
      capabilities: createSessionCapabilities(),
      admission,
      hostId: 'test-host',
      brokerInstance,
      limits: createDefaultLimits(),
      reservations: { session: 'session', evaluation: 'evaluation' },
      runtime: {
        homeDir: os.homedir(),
        tmpRootDir: path.join(directory, 'tmp'),
        policy: NodeReplSecurityPolicy.default(),
        readableRoots: [directory],
        envBaseline: {},
        createAdapter: () => kernel,
        sessionCapacity: () => admission.sessionCapacityDetails('session'),
      },
    });
    return { admission, registry, kernel };
  }

  it('frees a never-dispatched session on restart and retains its lost replay', async () => {
    const directory = makeRoot();
    const request = { requestId: rid(900), cwd: directory };
    const first = await broker(directory, 'first-broker');
    try {
      expect(await first.registry.open(request)).toMatchObject({ ok: true });
      expect(first.kernel.pending).toHaveLength(0);
    } finally {
      // Release only the fixture's journal lock. Disposing the old registry
      // would write an orderly close and erase the restart condition.
      await first.admission.close();
    }

    const second = await broker(directory, 'second-broker');
    try {
      const reopened = await second.admission.recover();
      expect(reopened.reservations['session'] ?? 0).toBe(0);
      expect(await second.admission.lookup(request.requestId)).toMatchObject({
        phase: 'lost',
        lostReason: 'broker-restart',
        reservationsReleased: true,
      });
      expect(await second.registry.open(request)).toMatchObject({
        ok: true,
        result: { state: 'closed', brokerInstance: 'first-broker' },
      });
      const fresh = await second.registry.open({
        ...request,
        requestId: rid(901),
      });
      expect(fresh.ok).toBe(true);
      if (fresh.ok) {
        expect(await second.registry.close(fresh.result.handle)).toMatchObject({
          ok: true,
        });
      }
    } finally {
      await second.admission.close();
    }
  });

  it('accounts for an interrupted shutdown revocation and recovers its unused slot', async () => {
    const directory = makeRoot();
    const request = { requestId: rid(910), cwd: directory };
    const first = await broker(directory, 'first-broker');
    const admit = first.admission.admitOrResolve.bind(first.admission);
    const transition = first.admission.transition.bind(first.admission);
    let announce!: () => void;
    const admitted = new Promise<void>((resolve) => {
      announce = resolve;
    });
    let resume!: () => void;
    const resumeOpen = new Promise<void>((resolve) => {
      resume = resolve;
    });
    vi.spyOn(first.admission, 'admitOrResolve').mockImplementation(
      async (value) => {
        const result = await admit(value);
        expect(result.kind).toBe('committed');
        announce();
        await resumeOpen;
        return result;
      },
    );
    vi.spyOn(first.admission, 'transition').mockImplementation(
      async (expected, event) => {
        if (event.kind === 'resolve')
          return {
            kind: 'rejected',
            error: {
              code: 'CAPACITY_EXCEEDED',
              phase: 'cleanup',
              retryable: true,
              message: 'fixture interrupted revoked-open settlement',
            },
          };
        return transition(expected, event);
      },
    );

    try {
      const open = first.registry.open(request);
      await admitted;
      const disposed = first.registry.dispose();
      resume();
      const failure = await open;
      await disposed;
      const before = await first.admission.lookup(request.requestId);
      expect(before).toMatchObject({
        phase: 'lost',
        reservationsReleased: false,
        sessionRecovery: 'never-dispatched',
      });
      expect(first.kernel.pending).toHaveLength(0);
      const outstanding = first.admission.restartSessionCapacity();
      await first.admission.close();

      const second = await broker(directory, 'second-broker');
      try {
        expect(await second.admission.lookup(request.requestId)).toMatchObject({
          phase: 'lost',
          reservationsReleased: true,
          lostReason: 'unknown',
          lookup: { session: { state: 'closed' } },
        });
        expect(failure).toMatchObject({
          ok: false,
          error: { code: 'CAPACITY_EXCEEDED', retryable: true },
        });
        expect(before?.lostReason).toBe('unknown');
        expect(outstanding).toMatchObject({ held: 1, missingProof: 0 });
        expect(second.admission.restartSessionCapacity()).toMatchObject({
          held: 0,
          missingProof: 0,
        });
        expect(
          await second.registry.open({ ...request, requestId: rid(911) }),
        ).toMatchObject({ ok: true });
      } finally {
        await second.registry.dispose();
        await second.admission.close();
      }
    } finally {
      resume();
      await first.registry.dispose();
      await first.admission.close();
    }
  });

  it('retains the old seat when a kernel could still be alive', async () => {
    const directory = makeRoot();
    const request = { requestId: rid(902), cwd: directory };
    const first = await broker(directory, 'first-broker');
    try {
      const opened = await first.registry.open(request);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error('fixture could not open its session');
      const executed = first.registry.execute(opened.result.handle, {
        requestId: rid(903),
        code: '1',
      });
      await vi.waitFor(() => expect(first.kernel.pending).toHaveLength(1));
      first.kernel.settleWith('ok');
      expect(await executed).toMatchObject({ ok: true });
    } finally {
      await first.admission.close();
    }

    const second = await broker(directory, 'second-broker');
    try {
      const reopened = await second.admission.recover();
      expect(reopened.reservations['session']).toBe(1);
      expect(second.admission.restartSessionCapacity()).toMatchObject({
        held: 1,
        missingProof: 1,
      });
      expect(await second.admission.lookup(request.requestId)).toMatchObject({
        phase: 'lost',
        lostReason: 'broker-restart',
        reservationsReleased: false,
      });
      const refused = await second.registry.open({
        ...request,
        requestId: rid(904),
      });
      expect(refused).toMatchObject({
        ok: false,
        error: {
          code: 'CAPACITY_EXCEEDED',
          nextStep: expect.stringMatching(
            /^A new session_open.*5 seconds.*ask the installation operator to stop the hub, verify the old kernels exited, and preview recovery with npm run recover-slots -- --backup <copy> --hub-port <port>.*SETUP\.md#recover-slots-after-a-broker-restart/,
          ),
          retryAfterMs: expect.any(Number),
          sessionCapacity: { restartHeld: 1, used: 1 },
        },
      });
      if (refused.ok) throw new Error('fixture unexpectedly freed the slot');
      expect(refused.error.retryAfterMs).toBeGreaterThan(0);
      expect(refused.error.retryAfterMs).toBeLessThanOrEqual(5000);
    } finally {
      await second.admission.close();
    }
  });

  it('uses retained cleanup proof when a session close loses its resolve write', async () => {
    const directory = makeRoot();
    const request = { requestId: rid(905), cwd: directory };
    let writesBeforeFault = Infinity;
    const first = await broker(directory, 'first-broker', () => {
      if (writesBeforeFault === 0)
        throw new Error('fixture interrupted resolve');
      writesBeforeFault -= 1;
    });
    try {
      const opened = await first.registry.open(request);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error('fixture could not open its session');
      const executed = first.registry.execute(opened.result.handle, {
        requestId: rid(906),
        code: '1',
      });
      await vi.waitFor(() => expect(first.kernel.pending).toHaveLength(1));
      first.kernel.settleWith('ok');
      expect(await executed).toMatchObject({ ok: true });

      // Close records the cleanup proof in the terminal frame. Interrupt
      // the next write, which releases the open reservation.
      writesBeforeFault = 1;
      expect(await first.registry.close(opened.result.handle)).toMatchObject({
        ok: false,
      });
    } finally {
      writesBeforeFault = Infinity;
      await first.admission.close();
    }

    const second = await broker(directory, 'second-broker');
    try {
      expect(
        (await second.admission.recover()).reservations['session'] ?? 0,
      ).toBe(0);
      expect(await second.admission.lookup(request.requestId)).toMatchObject({
        lookup: { lookupKind: 'session', session: { state: 'closed' } },
        reservationsReleased: true,
      });
    } finally {
      await second.admission.close();
    }
  });

  it('does not use a session marker to release a dependent operation', async () => {
    const directory = makeRoot();
    const request = { requestId: rid(907), cwd: directory };
    const first = await broker(directory, 'first-broker');
    try {
      const opened = await first.registry.open(request);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error('fixture could not open its session');
      const { hostId, brokerInstance, sessionId, generation } = opened.result;
      const operation = await first.admission.admitOrResolve({
        requestId: rid(908),
        canonicalHash: 'fixture-operation',
        kind: 'operation',
        owner: {
          hostId,
          brokerInstance,
          sessionId,
          generation: generation + 1,
        },
        workerIncarnation: 'fixture-worker',
        configVersion: 1,
        lookup: {
          lookupKind: 'operation',
          operation: {
            operationId: 'fixture-operation',
          } as unknown as OperationStatus,
        },
        reservations: { operation: 1 },
      });
      expect(operation.kind).toBe('committed');
    } finally {
      await first.admission.close();
    }

    const second = await broker(directory, 'second-broker');
    try {
      expect((await second.admission.recover()).reservations).toEqual({
        session: 1,
        operation: 1,
      });
      expect(await second.admission.lookup(rid(908))).toMatchObject({
        phase: 'lost',
        reservationsReleased: false,
      });
    } finally {
      await second.admission.close();
    }
  });
});

describe('error text names the next step', () => {
  it('gives a direct client its idle handle and directs hub operators to the all-clients list', async () => {
    const limits = createDefaultLimits();
    limits.sessions.maxAdmitted = 1;
    const { registry } = makeRegistry(undefined, undefined, { limits });
    try {
      const handle = await openSession(registry, 1);
      const refusal = await registry.open({
        requestId: rid(2),
        cwd: makeRoot(),
      });
      expect(refusal).toMatchObject({
        ok: false,
        error: { sessionCapacity: { holders: [{ handle, own: true }] } },
      });
      if (refusal.ok) throw new Error('expected capacity refusal');
      expect(refusal.error.nextStep).toContain('idle slot on this connection');
      expect(refusal.error.nextStep).toContain(handle);
      expect(refusal.error.nextStep).not.toContain('your idle slot');
      expect(refusal.error.nextStep).not.toContain('another client');
      expect((await registry.close(handle)).ok).toBe(true);
      const tagged = await registry.open(
        { requestId: rid(3), cwd: makeRoot() },
        { clientKey: 'first' },
      );
      if (!tagged.ok) throw new Error('open failed');
      const own = await registry.open(
        { requestId: rid(5), cwd: makeRoot() },
        { clientKey: 'first' },
      );
      if (own.ok) throw new Error('expected capacity refusal');
      expect(own.error.nextStep).toContain('your idle slot');
      expect(own.error.nextStep).toContain(tagged.result.handle);
      expect(own.error.nextStep).not.toContain('idle slot on this connection');
      const foreign = await registry.open(
        { requestId: rid(4), cwd: makeRoot() },
        { clientKey: 'second' },
      );
      if (foreign.ok) throw new Error('expected capacity refusal');
      expect(foreign.error.nextStep).toContain('session_list allClients: true');
      expect(foreign.error.nextStep).toContain('session_close operator: true');
      expect(foreign.error.nextStep).not.toContain(tagged.result.handle);
    } finally {
      await registry.dispose();
    }
  });

  it('separates quiet sessions from operator-reclaimable sessions and gives the remaining quiet time', async () => {
    let now = 1_000_000;
    const { registry } = makeRegistry(undefined, { now: () => now });
    try {
      const opened = await registry.open(
        { requestId: rid(1), cwd: makeRoot() },
        { clientKey: 'first' },
      );
      if (!opened.ok) throw new Error('open failed');
      const options = { clientKey: 'second', operator: true } as const;
      const close = () => registry.close(opened.result.handle, options);
      const list = () => registry.list({ clientKey: options.clientKey });
      expect(await list()).toMatchObject({
        ok: true,
        result: { otherClients: { open: 1, idle: 1, reclaimable: 0 } },
      });
      now += 9 * 60_000;
      expect(await close()).toMatchObject({
        ok: false,
        error: {
          code: 'REQUEST_CONFLICT',
          retryable: true,
          retryAfterMs: 60_000,
        },
      });
      now += 60_000;
      expect(await list()).toMatchObject({
        ok: true,
        result: { otherClients: { open: 1, idle: 1, reclaimable: 1 } },
      });
      expect((await close()).ok).toBe(true);
    } finally {
      await registry.dispose();
    }
  });
  it('says how a held session reservation frees', async () => {
    const limits = createDefaultLimits();
    limits.sessions.maxAdmitted = 4;
    const { registry } = makeRegistry(
      undefined,
      {
        now: () => 1_000_000,
        idleExpiryMs: 5 * 60_000,
      },
      { limits },
    );
    try {
      for (let index = 0; index < 4; index += 1)
        await openSession(registry, 30 + index);
      const refused = await registry.open({
        requestId: rid(40),
        cwd: makeRoot(),
      });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.code).toBe('CAPACITY_EXCEEDED');
      // A slot frees by closing a session or by idle release, not by a blind
      // one-second retry against a reservation that lasts an hour.
      expect(refused.error.nextStep).toContain('session_close');
      expect(refused.error.nextStep).toContain(
        new Date(1_300_000).toISOString(),
      );
      expect(refused.error.retryAfterMs).toBe(5 * 60_000);
    } finally {
      await registry.dispose();
    }
  });

  it('names the remedy for a stale generation and a foreign handle', async () => {
    const { registry } = makeRegistry();
    try {
      const handle = await openSession(registry, 41);
      const reset = await registry.reset(handle);
      expect(reset.ok).toBe(true);
      if (!reset.ok) return;
      const stale = await registry.execute(handle, {
        requestId: rid(42),
        code: '1',
      });
      expect(stale.ok).toBe(false);
      if (!stale.ok) {
        expect(stale.error.code).toBe('SESSION_GENERATION_STALE');
        expect(stale.error.nextStep).toContain('js_reset');
      }
      const current = reset.result.session;
      const foreign = sessionHandle(current.sessionId, current.generation, {
        hostId: current.hostId,
        brokerInstance: 'another-broker',
      });
      const refused = await registry.execute(foreign, {
        requestId: rid(43),
        code: '1',
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error.code).toBe('SESSION_WRONG_BROKER');
        expect(refused.error.nextStep).toContain('session_open');
      }
    } finally {
      await registry.dispose();
    }
  });
});

describe('lookup visibility', () => {
  // R3-3: a lookup record can outlive the session that asked for it. This
  // broker cannot prove an entry it no longer holds belongs to the caller, so
  // only the unstamped single-client case may see it.
  it('hides a session this broker cannot prove', () => {
    const { registry } = makeRegistry();
    expect(registry.sessionIdVisibleTo('s-unknown', 'k1')).toBe(false);
    expect(registry.sessionIdVisibleTo('s-unknown', '')).toBe(true);
  });

  it('shows a live session to its own tag alone', async () => {
    const { registry } = makeRegistry();
    const opened = await registry.open(
      { requestId: rid(1), cwd: makeRoot() },
      { clientKey: 'k1' },
    );
    if (!opened.ok) throw new Error('open failed');
    const id = opened.result.sessionId;
    expect(registry.sessionIdVisibleTo(id, 'k1')).toBe(true);
    expect(registry.sessionIdVisibleTo(id, 'k2')).toBe(false);
    expect(registry.sessionIdVisibleTo(id, '')).toBe(false);
    await registry.dispose();
  });
});
