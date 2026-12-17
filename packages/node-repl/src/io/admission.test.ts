/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DurableAdmissionService } from './admission.js';
import type { AdmissionServiceOptions } from './admission.js';
import type {
  AdmissionCandidate,
  AdmissionDecision,
  AdmissionRecord,
  TransitionDecision,
} from './admission-types.js';
import { JOURNAL_FILE_NAME, JournalError } from './journal.js';
import type { JsStatus, OperationStatus, Owner } from './types.js';

const WALL = 1_800_000_000_000;
const OWNER: Owner = {
  hostId: '<host-id>',
  brokerInstance: '<broker-instance>',
  sessionId: '<session-id>',
  generation: 1,
};

const directories: string[] = [];
const services: DurableAdmissionService[] = [];

afterEach(async () => {
  while (services.length > 0) {
    const service = services.pop();
    if (service !== undefined) {
      await service.close().catch(() => undefined);
    }
  }
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'node-repl-admission-'));
  directories.push(directory);
  return directory;
}

function retryId(timestamp: number, nonce: number): string {
  return `r1.${timestamp}.${nonce.toString(16).padStart(32, '0')}`;
}

function operationLookup(marker: string): AdmissionCandidate['lookup'] {
  return {
    lookupKind: 'operation',
    operation: { operationId: marker } as unknown as OperationStatus,
  };
}

function candidate(
  requestId: string,
  overrides: Partial<AdmissionCandidate> = {},
): AdmissionCandidate {
  return {
    requestId,
    kind: 'operation',
    canonicalHash: `sha256:${'a'.repeat(64)}`,
    owner: { ...OWNER },
    workerIncarnation: null,
    configVersion: 1,
    lookup: operationLookup('operation-1'),
    reservations: { slot: 1 },
    ...overrides,
  };
}

interface Clock {
  monotonic: number;
}

async function service(
  directory: string,
  clock: Clock,
  overrides: Partial<AdmissionServiceOptions> = {},
): Promise<DurableAdmissionService> {
  const created = await DurableAdmissionService.open({
    directory,
    capacity: { slot: 2 },
    maxRecords: 10,
    retentionMs: 1000,
    maxClockSkewMs: 300_000,
    now: () => WALL,
    monotonicNow: () => clock.monotonic,
    ...overrides,
  });
  services.push(created);
  return created;
}

function committed(decision: AdmissionDecision) {
  if (decision.kind !== 'committed') {
    throw new Error(`expected committed, received ${decision.kind}`);
  }
  return decision;
}

it('I45 times the submitted durable admission through publication without replay samples or observer authority', async () => {
  const clock = { monotonic: 0 };
  const samples: Array<{ duration: number; owner: unknown }> = [];
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entry = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let armed = false;
  const broker = await service(temporaryDirectory(), clock, {
    beforeSync: async () => {
      if (armed) {
        entered();
        await gate;
      }
    },
    diagnostics: {
      timing: (_stage, duration, owner) => {
        samples.push({ duration, owner });
        throw new Error('observer failure must not revoke a durable decision');
      },
    },
  });
  await broker.recover();
  armed = true;
  const input = candidate(retryId(WALL, 951));
  const pending = broker.admitOrResolve(input);
  await entry;
  expect(samples).toEqual([]);
  clock.monotonic = 25;
  release();
  expect((await pending).kind).toBe('committed');
  expect(samples).toEqual([
    {
      duration: 25,
      owner: { sessionId: OWNER.sessionId, generation: OWNER.generation },
    },
  ]);
  expect((await broker.admitOrResolve(input)).kind).toBe('retained');
  await broker.lookup(input.requestId);
  expect(samples).toHaveLength(1);
  expect(
    (await broker.admitOrResolve(candidate(retryId(WALL, 952)))).kind,
  ).toBe('committed');
  expect(samples).toHaveLength(2);
});

function transitioned(decision: TransitionDecision) {
  if (decision.kind !== 'committed') {
    throw new Error(`expected committed transition, received ${decision.kind}`);
  }
  return decision;
}

function rejectionCode(decision: AdmissionDecision | TransitionDecision) {
  if (decision.kind !== 'rejected') {
    throw new Error(`expected rejected, received ${decision.kind}`);
  }
  return decision.error.code;
}

function expectation(record: AdmissionRecord) {
  return {
    requestId: record.requestId,
    version: record.version,
    owner: record.owner,
    workerIncarnation: record.workerIncarnation,
  };
}

describe('admission identity and dispatch', () => {
  it('reports published diagnostic counts without waiting for a held journal write', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const admission = await service(
      temporaryDirectory(),
      { monotonic: 0 },
      {
        beforeSync: () => {
          enter();
          return gate;
        },
      },
    );
    const pending = admission.admitOrResolve(candidate(retryId(WALL, 71)));
    try {
      await entered;
      const during = admission.diagnostics();
      expect(during).toEqual({
        admissions: 0,
        pinned: 0,
        cap: 10,
        drainRetained: 0,
        pendingWrites: 1,
        reservations: {},
        capacity: { slot: 2 },
      });
      expect(Object.isFrozen(during.reservations)).toBe(true);
      expect(Object.isFrozen(during.capacity)).toBe(true);
      release();
      expect((await pending).kind).toBe('committed');
      expect(admission.diagnostics()).toEqual({
        admissions: 1,
        pinned: 1,
        cap: 10,
        drainRetained: 0,
        pendingWrites: 0,
        reservations: { slot: 1 },
        capacity: { slot: 2 },
      });
      expect(during.admissions).toBe(0);
      expect(during.reservations).toEqual({});
    } finally {
      release();
      await pending;
    }
  });

  it('commits a new admission once and resolves an identical retry', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock);
    const request = candidate(retryId(WALL, 1));

    const first = committed(await admission.admitOrResolve(request));
    expect(first.startToken.length).toBeGreaterThan(0);

    const second = await admission.admitOrResolve(candidate(retryId(WALL, 1)));
    expect(second.kind).toBe('retained');
    if (second.kind === 'retained') {
      expect('startToken' in second).toBe(false);
    }

    const conflict = await admission.admitOrResolve(
      candidate(retryId(WALL, 1), {
        canonicalHash: `sha256:${'b'.repeat(64)}`,
      }),
    );
    expect(rejectionCode(conflict)).toBe('REQUEST_CONFLICT');
  });

  it('consumes the start token on dispatch and never grants another', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock);
    const request = candidate(retryId(WALL, 2));
    const first = committed(await admission.admitOrResolve(request));

    const dispatched = transitioned(
      await admission.transition(expectation(first.record), {
        kind: 'dispatch',
        startToken: first.startToken,
        lookup: request.lookup,
      }),
    );
    expect(dispatched.record.phase).toBe('started');
    expect(dispatched.record.version).toBe(2);

    const repeated = await admission.transition(
      expectation(dispatched.record),
      {
        kind: 'dispatch',
        startToken: first.startToken,
        lookup: request.lookup,
      },
    );
    expect(rejectionCode(repeated)).toBe('REQUEST_CONFLICT');

    const forged = await admission.admitOrResolve(candidate(retryId(WALL, 3)));
    const forgedDispatch = await admission.transition(
      expectation(committed(forged).record),
      {
        kind: 'dispatch',
        startToken: first.startToken,
        lookup: request.lookup,
      },
    );
    expect(rejectionCode(forgedDispatch)).toBe('REQUEST_CONFLICT');
  });

  it('clones caller input and never persists raw request extras', async () => {
    const clock: Clock = { monotonic: 0 };
    const directory = temporaryDirectory();
    const admission = await service(directory, clock);
    const request = candidate(retryId(WALL, 4), {
      source: 'secret-source-text',
      env: { TOKEN: 'secret-environment-value' },
    } as unknown as Partial<AdmissionCandidate>);
    const first = committed(await admission.admitOrResolve(request));

    request.owner!.sessionId = '<mutated-session>';
    (request.reservations as Record<string, number>)['slot'] = 99;
    (
      request.lookup as { operation: { operationId: string } }
    ).operation.operationId = 'mutated-operation';

    const stored = await admission.lookup(first.record.requestId);
    expect(stored?.owner?.sessionId).toBe(OWNER.sessionId);
    expect(stored?.reservations['slot']).toBe(1);
    expect(
      (stored?.lookup as { operation: { operationId: string } }).operation
        .operationId,
    ).toBe('operation-1');

    (
      stored!.lookup as { operation: { operationId: string } }
    ).operation.operationId = 'mutated-again';
    const again = await admission.lookup(first.record.requestId);
    expect(
      (again?.lookup as { operation: { operationId: string } }).operation
        .operationId,
    ).toBe('operation-1');

    const journal = readFileSync(join(directory, JOURNAL_FILE_NAME), 'utf8');
    expect(journal).not.toContain('secret-source-text');
    expect(journal).not.toContain('secret-environment-value');
  });

  it('does not treat a worker incarnation as request identity', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock);
    const request = candidate(retryId(WALL, 6));
    committed(await admission.admitOrResolve(request));
    const retry = await admission.admitOrResolve(
      candidate(retryId(WALL, 6), {
        workerIncarnation: '<other-incarnation>',
      }),
    );
    expect(retry.kind).toBe('retained');
  });

  it('treats broker-minted lookup IDs as result data, not input identity', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock);
    committed(await admission.admitOrResolve(candidate(retryId(WALL, 5))));
    const retry = await admission.admitOrResolve(
      candidate(retryId(WALL, 5), {
        lookup: operationLookup('broker-minted-operation-2'),
      }),
    );
    expect(retry.kind).toBe('retained');
  });
});

describe('journal bounds', () => {
  it('refuses an over-frame admission explicitly', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      maxFrameBytes: 64,
      maxRecords: 100,
      capacity: { slot: 100 },
    });
    const decision = await admission.admitOrResolve(
      candidate(retryId(WALL, 7)),
    );
    expect(decision.kind).toBe('rejected');
    if (decision.kind === 'rejected') {
      expect(decision.error.code).toBe('CAPACITY_EXCEEDED');
      expect(decision.error.dimension).toBe('journal-frame');
    }
    expect(await admission.lookup(retryId(WALL, 7))).toBeNull();
  });

  it('refuses new admissions at the journal byte bound without uncertainty', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      maxJournalBytes: 4096,
      maxFrameBytes: 1024,
      compactAtBytes: 10_000_000,
      maxRecords: 100,
      capacity: { slot: 100 },
    });
    const first = committed(
      await admission.admitOrResolve(candidate(retryId(WALL, 8))),
    );
    let sawCapacity = false;
    for (let index = 1; index <= 20; index += 1) {
      const decision = await admission.admitOrResolve(
        candidate(retryId(WALL, 8 + index)),
      );
      if (decision.kind === 'rejected') {
        expect(decision.error.code).toBe('CAPACITY_EXCEEDED');
        expect(decision.error.dimension).toBe('journal-bytes');
        sawCapacity = true;
        break;
      }
      expect(decision.kind).toBe('committed');
    }
    expect(sawCapacity).toBe(true);
    const after = await admission.admitOrResolve(candidate(retryId(WALL, 99)));
    expect(after.kind).toBe('rejected');
    expect(await admission.lookup(first.record.requestId)).not.toBeNull();
  });
});

describe('request timestamp boundaries', () => {
  it('accepts the exact skew boundary and rejects one millisecond beyond', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      maxRecords: 100,
      capacity: { slot: 100 },
    });

    expect(
      (await admission.admitOrResolve(candidate(retryId(WALL + 300_000, 10))))
        .kind,
    ).toBe('committed');
    expect(
      rejectionCode(
        await admission.admitOrResolve(candidate(retryId(WALL + 300_001, 11))),
      ),
    ).toBe('REQUEST_CLOCK_SKEW');
  });

  it('expires exactly at the retention boundary, not one millisecond before', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      maxRecords: 100,
      capacity: { slot: 100 },
    });

    expect(
      rejectionCode(
        await admission.admitOrResolve(candidate(retryId(WALL - 1000, 12))),
      ),
    ).toBe('REQUEST_EXPIRED');
    expect(
      (await admission.admitOrResolve(candidate(retryId(WALL - 999, 13)))).kind,
    ).toBe('committed');
  });

  it('resolves a retained record before any elapsed-time check', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      retentionMs: 10,
    });
    const request = candidate(retryId(WALL, 14));
    committed(await admission.admitOrResolve(request));
    clock.monotonic = 5_000;

    const retry = await admission.admitOrResolve(candidate(retryId(WALL, 14)));
    expect(retry.kind).toBe('retained');
    expect((await admission.lookup(request.requestId))?.phase).toBe('admitted');
  });

  // DED-02 / api.md REQUEST_CLOCK_SKEW: "Admission for every start". Start
  // paths create provisional owners before their durable admission, so they
  // need the same age rule ahead of that work, without admitting anything.
  it('prechecks the same skew and expiry boundaries without admitting', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      maxRecords: 100,
      capacity: { slot: 100 },
    });

    expect(await admission.precheckFresh(retryId(WALL + 300_000, 20))).toBe(
      null,
    );
    const skewed = await admission.precheckFresh(retryId(WALL + 300_001, 21));
    expect(skewed).toMatchObject({
      code: 'REQUEST_CLOCK_SKEW',
      phase: 'admission',
      retryable: true,
    });
    expect(
      (await admission.precheckFresh(retryId(WALL - 1000, 22)))?.code,
    ).toBe('REQUEST_EXPIRED');
    expect(await admission.precheckFresh(retryId(WALL - 999, 23))).toBe(null);
    // The precheck is the admission rule itself, not a second copy of it.
    expect(
      rejectionCode(
        await admission.admitOrResolve(candidate(retryId(WALL + 300_001, 21))),
      ),
    ).toBe(skewed?.code);
    // Nothing was admitted, reserved or journaled by the prechecks.
    expect(await admission.lookup(retryId(WALL + 300_000, 20))).toBe(null);
    expect((await admission.recover()).records).toEqual([]);
    // Unsupported syntax is left to structural validation and admission.
    expect(await admission.precheckFresh('not-a-request-id')).toBe(null);
  });

  it('prechecks a retained record as fresh-exempt, before any age check', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      retentionMs: 10,
    });
    const request = candidate(retryId(WALL, 24));
    committed(await admission.admitOrResolve(request));
    clock.monotonic = 5_000;
    expect(await admission.precheckFresh(request.requestId)).toBe(null);
    expect((await admission.precheckFresh(retryId(WALL, 25)))?.code).toBe(
      'REQUEST_EXPIRED',
    );
  });
});

describe('expiry, reservations, and capacity', () => {
  it('gives host-wide process capacity advice without inventing a retry time', async () => {
    const admission = await service(
      temporaryDirectory(),
      { monotonic: 0 },
      {
        capacity: { 'processes.global': 1 },
      },
    );
    const request = (nonce: number, count: number) =>
      candidate(retryId(WALL, nonce), {
        reservations: { 'processes.global': count },
      });
    committed(await admission.admitOrResolve(request(19, 1)));
    const full = await admission.admitOrResolve(request(20, 1));
    expect(full).toMatchObject({
      kind: 'rejected',
      error: {
        code: 'CAPACITY_EXCEEDED',
        dimension: 'processes.global',
        retryable: true,
        nextStep: expect.stringMatching(/io_wait.*io_capabilities/),
      },
    });
    if (full.kind !== 'rejected') throw new Error('expected capacity refusal');
    expect(full.error).not.toHaveProperty('retryAfterMs');
    const oversized = await admission.admitOrResolve(request(21, 2));
    expect(oversized).toMatchObject({
      kind: 'rejected',
      error: {
        code: 'CAPACITY_EXCEEDED',
        dimension: 'processes.global',
        retryable: false,
        nextStep: expect.stringMatching(/reduce.*processes.global/i),
      },
    });
  });
  it('keeps unresolved records pinned and releases capacity only on resolve', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      maxRecords: 2,
      capacity: { slot: 1 },
    });
    const first = committed(
      await admission.admitOrResolve(candidate(retryId(WALL, 20))),
    );
    expect(
      rejectionCode(
        await admission.admitOrResolve(candidate(retryId(WALL, 21))),
      ),
    ).toBe('CAPACITY_EXCEEDED');

    const terminal = transitioned(
      await admission.transition(expectation(first.record), {
        kind: 'terminal',
        lookup: operationLookup('operation-terminal'),
      }),
    );
    clock.monotonic = 2_000;
    expect(await admission.lookup(first.record.requestId)).not.toBeNull();

    const resolved = transitioned(
      await admission.transition(expectation(terminal.record), {
        kind: 'resolve',
        lookup: operationLookup('operation-resolved'),
      }),
    );
    expect(resolved.record.lifecycleResolvedAt).toBe(WALL + 2_000);

    clock.monotonic = 4_000;
    expect(await admission.lookup(first.record.requestId)).toBeNull();
    expect(await admission.expire()).toBe(1);
    expect(
      (await admission.admitOrResolve(candidate(retryId(WALL + 4_000, 21))))
        .kind,
    ).toBe('committed');
  });

  it('refuses a new admission at the record cap while control operations work', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock, {
      maxRecords: 1,
      capacity: { slot: 2 },
    });
    const first = committed(
      await admission.admitOrResolve(candidate(retryId(WALL, 22))),
    );
    expect(
      rejectionCode(
        await admission.admitOrResolve(candidate(retryId(WALL, 23))),
      ),
    ).toBe('CAPACITY_EXCEEDED');

    expect(await admission.lookup(first.record.requestId)).not.toBeNull();
    const terminal = transitioned(
      await admission.transition(expectation(first.record), {
        kind: 'terminal',
        lookup: operationLookup('operation-terminal'),
      }),
    );
    expect(terminal.record.phase).toBe('terminal');
  });

  it('serializes concurrent identical admissions', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock);
    const request = candidate(retryId(WALL, 24));
    const decisions = await Promise.all([
      admission.admitOrResolve(request),
      admission.admitOrResolve(candidate(retryId(WALL, 24))),
    ]);
    const kinds = decisions.map((decision) => decision.kind).sort();
    expect(kinds).toEqual(['committed', 'retained']);
    const snapshot = await admission.recover();
    expect(snapshot.reservations['slot']).toBe(1);
  });
});

describe('restart recovery', () => {
  it('explains how to recover when too many kernel exits remain unproved', async () => {
    const admission = await service(temporaryDirectory(), { monotonic: 0 });
    const owner = { ...OWNER, hostId: admission.installationId };
    const lookup = {
      lookupKind: 'session',
      session: { ...owner, state: 'open' },
    } as AdmissionCandidate['lookup'];
    const admitted = committed(
      await admission.admitOrResolve(
        candidate(retryId(WALL, 940), { kind: 'session', owner: null, lookup }),
      ),
    );
    let { record } = transitioned(
      await admission.transition(expectation(admitted.record), {
        kind: 'dispatch',
        startToken: admitted.startToken,
        lookup,
        trackSessionKernels: true,
      }),
    );
    for (let i = 0; i < 32; i += 1) {
      ({ record } = transitioned(
        await admission.transition(expectation(record), {
          kind: 'session-kernel',
          lookup,
          identity: { pid: 100 + i, createdAt: 1000 + i },
        }),
      ));
    }
    const refusal = await admission.transition(expectation(record), {
      kind: 'session-kernel',
      lookup,
      identity: { pid: 132, createdAt: 1032 },
    });
    expect(refusal).toMatchObject({
      kind: 'rejected',
      error: {
        code: 'CAPACITY_EXCEEDED',
        dimension: 'session.kernels',
        retryable: false,
        nextStep: expect.stringMatching(
          /session_close.*session_open.*once every 5 seconds.*ask the installation operator to stop the hub, verify the old kernels exited, and preview recovery with npm run recover-slots.*SETUP\.md#recover-slots-after-a-broker-restart/,
        ),
      },
    });
    expect(record.sessionKernels).toHaveLength(32);
    expect((await admission.lookup(record.requestId))?.version).toBe(
      record.version,
    );
  });
  it('reclaims a restart-lost session only after every recorded kernel is gone', async () => {
    const directory = temporaryDirectory();
    const clock = { monotonic: 0 };
    const gone = new Set<number>();
    let snapshots = 0;
    const capacity = { slot: 1, evaluation: 1 };
    const options = {
      capacity,
      retentionMs: 10_000,
      observeSessionKernelExits: () => {
        snapshots += 1;
        return ({ pid }: { pid: number }) => gone.has(pid);
      },
    };
    const first = await service(directory, clock, options);
    const owner = { ...OWNER, hostId: first.installationId };
    const lookup = {
      lookupKind: 'session',
      session: { ...owner, state: 'open' },
    } as AdmissionCandidate['lookup'];
    const request = candidate(retryId(WALL, 941), {
      kind: 'session',
      owner: null,
      lookup,
    });
    const admitted = committed(await first.admitOrResolve(request));
    const dispatched = transitioned(
      await first.transition(expectation(admitted.record), {
        kind: 'dispatch',
        startToken: admitted.startToken,
        lookup,
        trackSessionKernels: true,
      }),
    );
    const predecessor = await first.transition(expectation(dispatched.record), {
      kind: 'session-kernel',
      lookup,
      identity: { pid: 101, createdAt: 1234 },
    });
    const successor = await first.transition(
      expectation(
        predecessor.kind === 'committed'
          ? predecessor.record
          : dispatched.record,
      ),
      {
        kind: 'session-kernel',
        lookup,
        identity: { pid: 102, createdAt: 1240 },
      },
    );
    const evaluationLookup: AdmissionCandidate['lookup'] = {
      lookupKind: 'evaluation',
      evaluation: {
        generation: owner.generation,
        sessionId: owner.sessionId,
      } as JsStatus,
    };
    const evaluation = committed(
      await first.admitOrResolve(
        candidate(retryId(WALL, 942), {
          kind: 'evaluation',
          owner,
          lookup: evaluationLookup,
          reservations: { evaluation: 1 },
        }),
      ),
    );
    transitioned(
      await first.transition(expectation(evaluation.record), {
        kind: 'dispatch',
        startToken: evaluation.startToken,
        lookup: evaluationLookup,
      }),
    );
    await first.close();

    const fresh = { ...request, requestId: retryId(WALL, 943) };
    gone.add(102);
    const second = await service(directory, clock, options);
    expect(second.restartSessionCapacity()).toMatchObject({
      held: 1,
      missingProof: 0,
    });
    expect(await second.lookup(request.requestId)).toMatchObject({
      phase: 'lost',
      lostReason: 'broker-restart',
      reservationsReleased: false,
    });
    expect(rejectionCode(await second.admitOrResolve(fresh))).toBe(
      'CAPACITY_EXCEEDED',
    );
    gone.add(101);
    const before = snapshots;
    expect(rejectionCode(await second.admitOrResolve(fresh))).toBe(
      'CAPACITY_EXCEEDED',
    );
    expect(snapshots).toBe(before);
    clock.monotonic += 5000;
    expect(
      (
        await second.admitOrResolve({
          ...fresh,
          requestId: retryId(WALL + 5000, 943),
        })
      ).kind,
    ).toBe('committed');
    expect(snapshots).toBe(before + 1);
    expect(predecessor.kind).toBe('committed');
    expect(successor.kind).toBe('committed');
    expect(second.restartSessionCapacity()).toEqual({
      held: 0,
      missingProof: 0,
      nextStep: null,
      retryAfterMs: null,
    });
    expect(await second.lookup(request.requestId)).toMatchObject({
      phase: 'lost',
      lostReason: 'broker-restart',
      reservationsReleased: true,
    });
    expect(await second.lookup(evaluation.record.requestId)).toMatchObject({
      phase: 'lost',
      reservationsReleased: true,
    });
    await second.close();

    const reopened = await service(directory, clock, options);
    expect(await reopened.lookup(request.requestId)).toMatchObject({
      phase: 'lost',
      reservationsReleased: true,
    });
    expect((await reopened.recover()).reservations).toEqual({});
  });

  it('reconciles started work to lost without issuing a new start', async () => {
    const clock: Clock = { monotonic: 0 };
    const directory = temporaryDirectory();
    const firstService = await service(directory, clock);
    const request = candidate(retryId(WALL, 30));
    const first = committed(await firstService.admitOrResolve(request));
    const dispatched = transitioned(
      await firstService.transition(expectation(first.record), {
        kind: 'dispatch',
        startToken: first.startToken,
        lookup: request.lookup,
      }),
    );
    await firstService.close();

    const clock2: Clock = { monotonic: 0 };
    const secondService = await service(directory, clock2);
    const snapshot = await secondService.recover();
    expect(snapshot.records).toHaveLength(1);
    expect(snapshot.records[0].phase).toBe('lost');
    expect(snapshot.records[0].version).toBe(dispatched.record.version + 1);
    expect(snapshot.reservations['slot']).toBe(1);

    const retry = await secondService.admitOrResolve(
      candidate(retryId(WALL, 30)),
    );
    expect(retry.kind).toBe('retained');
    if (retry.kind === 'retained') {
      expect('startToken' in retry).toBe(false);
      expect(retry.record.phase).toBe('lost');
    }

    const resolved = transitioned(
      await secondService.transition(expectation(snapshot.records[0]), {
        kind: 'resolve',
        lookup: operationLookup('operation-recovered'),
      }),
    );
    expect(resolved.record.reservationsReleased).toBe(true);
    expect(
      (await secondService.recover()).reservations['slot'],
    ).toBeUndefined();
  });

  it('keeps terminal-but-unresolved records pinned across restart', async () => {
    const clock: Clock = { monotonic: 0 };
    const directory = temporaryDirectory();
    const firstService = await service(directory, clock, {
      capacity: { slot: 1 },
    });
    const first = committed(
      await firstService.admitOrResolve(candidate(retryId(WALL, 31))),
    );
    const terminal = transitioned(
      await firstService.transition(expectation(first.record), {
        kind: 'terminal',
        lookup: operationLookup('operation-terminal'),
      }),
    );
    await firstService.close();

    const clock2: Clock = { monotonic: 0 };
    const secondService = await service(directory, clock2, {
      capacity: { slot: 1 },
    });
    const snapshot = await secondService.recover();
    expect(snapshot.records[0].phase).toBe('terminal');
    expect(snapshot.reservations['slot']).toBe(1);
    expect(
      rejectionCode(
        await secondService.admitOrResolve(candidate(retryId(WALL, 32))),
      ),
    ).toBe('CAPACITY_EXCEEDED');

    transitioned(
      await secondService.transition(expectation(terminal.record), {
        kind: 'resolve',
        lookup: operationLookup('operation-resolved'),
      }),
    );
    expect(
      (await secondService.recover()).reservations['slot'],
    ).toBeUndefined();
  });
});

describe('storage fault boundaries', () => {
  it('repairs a torn tail and reports the discarded bytes', async () => {
    const clock: Clock = { monotonic: 0 };
    const directory = temporaryDirectory();
    const firstService = await service(directory, clock);
    const request = candidate(retryId(WALL, 40));
    committed(await firstService.admitOrResolve(request));
    await firstService.close();

    appendFileSync(
      join(directory, JOURNAL_FILE_NAME),
      Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01]),
    );

    const secondService = await service(directory, { monotonic: 0 });
    expect(secondService.storageRecovery.tornTailBytes).toBe(5);
    expect(secondService.storageRecovery.quarantinedTailFile).not.toBeNull();
    const quarantined = readFileSync(
      join(directory, secondService.storageRecovery.quarantinedTailFile!),
    );
    expect([...quarantined]).toEqual([0xde, 0xad, 0xbe, 0xef, 0x01]);
    expect(await secondService.lookup(request.requestId)).not.toBeNull();
  });

  it('refuses a corrupt frame explicitly', async () => {
    const clock: Clock = { monotonic: 0 };
    const directory = temporaryDirectory();
    const firstService = await service(directory, clock);
    committed(await firstService.admitOrResolve(candidate(retryId(WALL, 41))));
    await firstService.close();

    const journalPath = join(directory, JOURNAL_FILE_NAME);
    const bytes = readFileSync(journalPath);
    bytes[12] = bytes[12] ^ 0xff;
    writeFileSync(journalPath, bytes);

    await expect(
      DurableAdmissionService.open({
        directory,
        capacity: { slot: 1 },
        now: () => WALL,
        monotonicNow: () => 0,
      }),
    ).rejects.toThrow(JournalError);
  });

  it('retains uncertainty evidence when the journal frame is absent', async () => {
    const clock: Clock = { monotonic: 0 };
    const directory = temporaryDirectory();
    const admission = await service(directory, clock, {
      beforeSync: () => {
        throw new Error('injected sync fault');
      },
    });
    const request = candidate(retryId(WALL, 44));
    expect((await admission.admitOrResolve(request)).kind).toBe('uncertain');
    await admission.close();

    rmSync(join(directory, JOURNAL_FILE_NAME), { force: true });
    const reopened = await service(directory, { monotonic: 0 });
    expect(reopened.storageRecovery.uncertainRecords).toBe(1);
    const found = await reopened.lookup(request.requestId);
    expect(found?.phase).toBe('lost');
    const retry = await reopened.admitOrResolve(candidate(retryId(WALL, 44)));
    expect(retry.kind).toBe('retained');
    if (retry.kind === 'retained') {
      expect('startToken' in retry).toBe(false);
    }
    const resolved = transitioned(
      await reopened.transition(expectation(found!), {
        kind: 'resolve',
        lookup: operationLookup('operation-recovered'),
      }),
    );
    expect(resolved.record.reservationsReleased).toBe(true);
    expect(
      readdirSync(directory).filter((name) => name.startsWith('uncertain-')),
    ).toHaveLength(0);
  });

  it('keeps the event loop responsive during delayed persistence', async () => {
    const clock: Clock = { monotonic: 0 };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const admission = await service(temporaryDirectory(), clock, {
      beforeSync: () => gate,
    });
    let ticks = 0;
    let settled = false;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);
    try {
      const pending = admission.admitOrResolve(candidate(retryId(WALL, 45)));
      pending.finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(ticks).toBeGreaterThan(0);
      expect(settled).toBe(false);
      release();
      expect((await pending).kind).toBe('committed');
    } finally {
      clearInterval(timer);
    }
  });

  it('surfaces an uncertain commit without issuing a token', async () => {
    const clock: Clock = { monotonic: 0 };
    const directory = temporaryDirectory();
    const admission = await service(directory, clock, {
      beforeSync: () => {
        throw new Error('injected sync fault');
      },
    });
    const request = candidate(retryId(WALL, 42));
    const uncertain = await admission.admitOrResolve(request);
    expect(uncertain.kind).toBe('uncertain');
    if (uncertain.kind === 'uncertain') {
      expect(uncertain.record?.phase).toBe('lost');
      expect(uncertain.record?.lookup.lookupKind).toBe('operation');
      if (uncertain.record?.lookup.lookupKind === 'operation') {
        expect(uncertain.record.lookup.operation).toMatchObject({
          terminal: 'lost',
          cleanupComplete: false,
        });
      }
      expect(uncertain.error.code).toBe('INTERNAL');
    }
    expect(
      (await admission.admitOrResolve(candidate(retryId(WALL, 43)))).kind,
    ).toBe('uncertain');
    await admission.close();

    const reopened = await service(directory, { monotonic: 0 });
    await reopened.recover();
    const found = await reopened.lookup(request.requestId);
    if (found !== null) {
      expect(found.phase).toBe('lost');
      expect(
        (await reopened.admitOrResolve(candidate(retryId(WALL, 42)))).kind,
      ).toBe('retained');
    }
  });
});

describe('transition validation and ownership', () => {
  it('matches lookup kinds and validates the captured owner', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock);
    const request = candidate(retryId(WALL, 50));
    const first = committed(await admission.admitOrResolve(request));

    const wrongKind = await admission.transition(expectation(first.record), {
      kind: 'terminal',
      lookup: { lookupKind: 'session', session: {} } as never,
    });
    expect(rejectionCode(wrongKind)).toBe('ARGUMENT_INVALID');

    const resolveTooEarly = await admission.transition(
      expectation(first.record),
      { kind: 'resolve', lookup: request.lookup },
    );
    expect(rejectionCode(resolveTooEarly)).toBe('REQUEST_CONFLICT');

    const staleVersion = await admission.transition(
      { ...expectation(first.record), version: 2 },
      { kind: 'terminal', lookup: request.lookup },
    );
    expect(rejectionCode(staleVersion)).toBe('REQUEST_CONFLICT');

    const wrongOwner = await admission.transition(
      {
        ...expectation(first.record),
        owner: { ...OWNER, generation: 2 },
      },
      { kind: 'terminal', lookup: request.lookup },
    );
    expect(rejectionCode(wrongOwner)).toBe('OPERATION_NOT_OWNED');

    const wrongIncarnation = await admission.transition(
      {
        ...expectation(first.record),
        workerIncarnation: '<other-incarnation>',
      },
      { kind: 'terminal', lookup: request.lookup },
    );
    expect(rejectionCode(wrongIncarnation)).toBe('NATIVE_HANDLE_STALE');

    const unknown = await admission.transition(
      {
        ...expectation(first.record),
        requestId: retryId(WALL, 51),
      },
      { kind: 'terminal', lookup: request.lookup },
    );
    expect(rejectionCode(unknown)).toBe('OPERATION_UNKNOWN');

    const terminal = transitioned(
      await admission.transition(expectation(first.record), {
        kind: 'terminal',
        lookup: operationLookup('operation-terminal'),
      }),
    );
    const resolved = transitioned(
      await admission.transition(expectation(terminal.record), {
        kind: 'resolve',
        lookup: operationLookup('operation-resolved'),
      }),
    );
    const duplicate = await admission.transition(expectation(resolved.record), {
      kind: 'resolve',
      lookup: operationLookup('operation-resolved'),
    });
    expect(rejectionCode(duplicate)).toBe('REQUEST_CONFLICT');
  });

  it('keeps installation identity stable and excludes a second owner', async () => {
    const clock: Clock = { monotonic: 0 };
    const directory = temporaryDirectory();
    const firstService = await service(directory, clock);
    expect(firstService.installationId).toMatch(/^[0-9a-f]{32}$/);

    await expect(
      DurableAdmissionService.open({
        directory,
        capacity: { slot: 1 },
        now: () => WALL,
        monotonicNow: () => 0,
      }),
    ).rejects.toThrow(JournalError);

    await firstService.close();
    const secondService = await service(directory, { monotonic: 0 });
    expect(secondService.installationId).toBe(firstService.installationId);
  });
});
describe('a refused terminal frame settles the row as lost', () => {
  // A terminal projection is larger than the provisional row it replaces, so the
  // same frame bound that admitted the start can refuse the settlement. The
  // known outcome cannot be recorded, so the row settles as the lost/unknown
  // frame instead: it never strands an ownerless admitted row in a serving
  // process, and a replay reads that outcome rather than an admission that
  // never settles.
  function oversizedLookup(): AdmissionCandidate['lookup'] {
    return {
      lookupKind: 'operation',
      operation: {
        operationId: 'operation-oversized',
        terminal: 'timed_out',
        detail: 'x'.repeat(4096),
      } as unknown as OperationStatus,
    };
  }

  function lostTerminal(record: AdmissionRecord | null): string | undefined {
    if (record === null || record.lookup.lookupKind !== 'operation')
      return undefined;
    return record.lookup.operation.terminal ?? undefined;
  }

  async function expectSettledLost(
    admission: DurableAdmissionService,
    request: AdmissionCandidate,
  ): Promise<void> {
    const record = await admission.lookup(request.requestId);
    expect(record?.phase).toBe('lost');
    expect(record?.provisional).toBeUndefined();
    expect(record?.lostReason).toBe('unknown');
    expect(record?.lifecycleResolvedAt).not.toBeNull();
    expect(record?.reservationsReleased).toBe(true);
    expect(lostTerminal(record)).toBe('lost');
    // A replay reads that outcome; it never loops on admission settling.
    const replay = await admission.admitOrResolve(request);
    expect(replay.kind).toBe('retained');
    if (replay.kind === 'retained') {
      expect(replay.record.phase).toBe('lost');
      expect(lostTerminal(replay.record)).toBe('lost');
    }
    // Storage still serves: a poisoned layer would answer with a failure.
    expect(
      (await admission.admitOrResolve(candidate(retryId(WALL, 73)))).kind,
    ).toBe('committed');
  }

  it('settles a refused terminal frame as lost for resolveProvisional', async () => {
    const admission = await service(
      temporaryDirectory(),
      { monotonic: 0 },
      {
        maxFrameBytes: 1024,
        maxRecords: 100,
        capacity: { slot: 100 },
      },
    );
    await admission.recover();
    const request = candidate(retryId(WALL, 70));
    expect((await admission.ensureProvisional(request)).ok).toBe(true);
    await admission.resolveProvisional(request.requestId, oversizedLookup());
    await expectSettledLost(admission, request);
  });

  it('settles a refused refusal frame as lost for refuseProvisional', async () => {
    const admission = await service(
      temporaryDirectory(),
      { monotonic: 0 },
      {
        maxFrameBytes: 1024,
        maxRecords: 100,
        capacity: { slot: 100 },
      },
    );
    await admission.recover();
    const request = candidate(retryId(WALL, 72));
    expect((await admission.ensureProvisional(request)).ok).toBe(true);
    await admission.refuseProvisional(request.requestId, {
      code: 'PROGRAM_NOT_FOUND',
      phase: 'launch',
      message: 'y'.repeat(4096),
      retryable: false,
      certainty: 'proved',
    });
    await expectSettledLost(admission, request);
  });
});

describe('a pre-launch settlement is writable at ordinary journal fullness', () => {
  // The row's own reserve pays for its settlement frame. A room gate that counts
  // that reserve as already spent refuses every settlement exactly when the
  // journal is ordinarily full, which is when they matter: transitionInternal
  // has no gate, so neither does the pre-launch writer.
  async function atOrdinaryFullness(): Promise<{
    admission: DurableAdmissionService;
    request: AdmissionCandidate;
  }> {
    const admission = await service(
      temporaryDirectory(),
      { monotonic: 0 },
      {
        maxJournalBytes: 14_000,
        // Large enough for the settlement frame and its error block. Three
        // frames per record is the reserve, so a couple of records exhaust the
        // journal and leave less room than any settlement frame needs.
        maxFrameBytes: 2000,
        compactAtBytes: 1_000_000,
        maxRecords: 200,
        capacity: { slot: 1000 },
      },
    );
    await admission.recover();
    const request = candidate(retryId(WALL, 84));
    expect((await admission.ensureProvisional(request)).ok).toBe(true);
    // Fill to ordinary fullness: the next admission is refused for the journal
    // byte bound, exactly as the corrections case pins it.
    let rejected = false;
    for (let index = 1; index < 60; index += 1) {
      const decision = await admission.admitOrResolve(
        candidate(retryId(WALL, 84 + index)),
      );
      if (decision.kind === 'rejected') {
        expect(decision.error.code).toBe('CAPACITY_EXCEEDED');
        expect(decision.error.dimension).toBe('journal-bytes');
        rejected = true;
        break;
      }
    }
    expect(rejected).toBe(true);
    return { admission, request };
  }

  it('commits a resolved terminal with the row reserve paying for it', async () => {
    const { admission, request } = await atOrdinaryFullness();
    await admission.resolveProvisional(request.requestId, {
      lookupKind: 'operation',
      operation: {
        operationId: 'operation-full',
        terminal: 'timed_out',
        detail: 'z'.repeat(900),
      } as unknown as OperationStatus,
    });
    const resolved = await admission.lookup(request.requestId);
    expect(resolved?.phase).toBe('terminal');
    expect(resolved?.lifecycleResolvedAt).not.toBeNull();
    expect(resolved?.reservationsReleased).toBe(true);
  });

  it('commits a refusal with the row reserve paying for it', async () => {
    const { admission, request } = await atOrdinaryFullness();
    await admission.refuseProvisional(request.requestId, {
      code: 'PROGRAM_NOT_FOUND',
      phase: 'launch',
      // Big enough to exceed the journal's residual room, small enough to fit
      // the frame bound: this case pins the room gate, not the frame bound.
      message: 'y'.repeat(400),
      retryable: false,
      certainty: 'proved',
    });
    const refused = await admission.lookup(request.requestId);
    expect(refused?.phase).toBe('terminal');
    expect(refused?.lifecycleResolvedAt).not.toBeNull();
    expect(refused?.reservationsReleased).toBe(true);
    expect(refused?.refusal?.code).toBe('PROGRAM_NOT_FOUND');
  });
});

describe('an unsuperseded provisional row resolves with its own terminal', () => {
  it('records the terminal the owner reached and replays it', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock);
    await admission.recover();
    const request = candidate(retryId(WALL, 60));
    const provisional = await admission.ensureProvisional(request);
    if (!provisional.ok) throw new Error('the provisional row must be written');
    expect(provisional.record.provisional).toBe(true);
    expect(provisional.record.lifecycleResolvedAt).toBeNull();

    const terminal = operationLookup('operation-deadline');
    await admission.resolveProvisional(request.requestId, terminal);
    const record = await admission.lookup(request.requestId);
    expect(record?.phase).toBe('terminal');
    expect(record?.provisional).toBeUndefined();
    expect(record?.lifecycleResolvedAt).not.toBeNull();
    expect(record?.reservationsReleased).toBe(true);
    expect(record?.lookup).toEqual(terminal);

    // The same request replays the recorded outcome; it never starts again.
    const replay = await admission.admitOrResolve(request);
    if (replay.kind !== 'retained') {
      throw new Error(`expected retained, received ${replay.kind}`);
    }
    expect(replay.record.phase).toBe('terminal');
    expect(replay.record.lookup).toEqual(terminal);
  });

  it('leaves a row the full admission already superseded alone', async () => {
    const clock: Clock = { monotonic: 0 };
    const admission = await service(temporaryDirectory(), clock);
    const request = candidate(retryId(WALL, 61));
    expect(
      committed(await admission.admitOrResolve(request)).record.phase,
    ).toBe('admitted');
    await admission.resolveProvisional(
      request.requestId,
      operationLookup('operation-late'),
    );
    const record = await admission.lookup(request.requestId);
    expect(record?.phase).toBe('admitted');
    expect(record?.lifecycleResolvedAt).toBeNull();
    expect(record?.reservationsReleased).toBe(false);
    expect(record?.lookup).toEqual(request.lookup);
  });
});

describe('a refused durable frame compacts the journal once', () => {
  it('frees room after a frame the journal bound refuses', async () => {
    const directory = temporaryDirectory();
    const admission = await service(
      directory,
      { monotonic: 0 },
      {
        maxFrameBytes: 1024,
        maxJournalBytes: 1_000_000,
        // No automatic compaction: the refusal below is the only trigger.
        compactAtBytes: 10_000_000,
        maxRecords: 100,
        capacity: { slot: 100 },
      },
    );
    // Give the journal history, so a compaction has superseded frames to drop.
    for (let index = 0; index < 6; index += 1) {
      const request = candidate(retryId(WALL, 100 + index));
      const admitted = committed(await admission.admitOrResolve(request));
      transitioned(
        await admission.transition(expectation(admitted.record), {
          kind: 'terminal',
          lookup: request.lookup,
        }),
      );
      const terminal = await admission.lookup(request.requestId);
      if (terminal === null) throw new Error('terminal record missing');
      transitioned(
        await admission.transition(expectation(terminal), {
          kind: 'resolve',
          lookup: request.lookup,
        }),
      );
    }
    const journalBytes = () =>
      statSync(`${directory}/${JOURNAL_FILE_NAME}`).size;

    const live = candidate(retryId(WALL, 200));
    const admitted = committed(await admission.admitOrResolve(live));
    const beforeRefusal = journalBytes();
    const oversized = {
      lookupKind: 'operation',
      operation: {
        operationId: 'operation-oversized',
        detail: 'z'.repeat(4096),
      } as unknown as OperationStatus,
    };
    const rejected = await admission.transition(expectation(admitted.record), {
      kind: 'terminal',
      lookup: oversized as AdmissionCandidate['lookup'],
    });
    expect(rejected.kind).toBe('rejected');
    if (rejected.kind === 'rejected') {
      expect(rejected.error.code).toBe('CAPACITY_EXCEEDED');
      expect(rejected.error.dimension).toBe('journal-frame');
    }
    // A refused frame is journal pressure: the write path compacts once, so the
    // file shrinks by the superseded versions instead of the loop retrying into
    // the same wall.
    expect(journalBytes()).toBeLessThan(beforeRefusal);
    // The record itself is untouched by the refusal.
    const untouched = await admission.lookup(live.requestId);
    expect(untouched?.phase).toBe('admitted');
    expect(untouched?.lifecycleResolvedAt).toBeNull();
  });
});
