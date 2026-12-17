/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import { STREAM_DIRECTION_DESCRIPTION } from './operation-tools.js';
import { applySpecDefaults } from './operations.js';
import {
  harness,
  limits,
  managedHandle,
  requestId,
  spawnSpec,
  statusOf,
  waitUntil,
} from './operations.broker.harness.js';
import type { IoSpec } from './types.js';

const asSpec = (value: Record<string, unknown>): IoSpec =>
  value as unknown as IoSpec;

describe('spec defaults', () => {
  it('fills the host shell engine and runs the script once', () => {
    expect(
      applySpecDefaults(asSpec({ kind: 'shell', script: 'printf hi' }), 'bash'),
    ).toMatchObject({ engine: 'bash', mode: 'script' });
  });

  it('keeps explicit shell values and gives an interactive shell a terminal', () => {
    expect(
      applySpecDefaults(
        asSpec({
          kind: 'shell',
          script: 'x',
          engine: 'cmd',
          mode: 'terminal',
        }),
        'bash',
      ),
    ).toMatchObject({ engine: 'cmd', mode: 'terminal' });
    expect(
      applySpecDefaults(
        asSpec({ kind: 'shell', script: 'x', interactive: true }),
        'bash',
      ),
    ).toMatchObject({ mode: 'terminal' });
  });

  it('defaults a spawn to bytes and leaves other kinds untouched', () => {
    expect(
      applySpecDefaults(asSpec({ kind: 'spawn', program: 'x' }), undefined),
    ).toMatchObject({ mode: 'bytes' });
    const copy = asSpec({ kind: 'copy' });
    expect(applySpecDefaults(copy, 'bash')).toBe(copy);
  });

  it('does not invent an engine when the host has no default', () => {
    expect(
      applySpecDefaults(asSpec({ kind: 'shell', script: 'x' }), undefined),
    ).not.toHaveProperty('engine');
  });
});

describe('admitted shapes without a mode', () => {
  it('runs a shell spec that names neither an engine nor a mode', async () => {
    const { broker, backend } = await harness({
      shell: true,
      defaultShellEngine: () => 'bash',
    });
    const run = await broker.run({
      session: managedHandle,
      requestId,
      spec: asSpec({ kind: 'shell', script: 'printf hi' }),
      waitMs: 0,
    });
    if (!run.ok) throw run.error;
    await waitUntil(() => backend.spawnInput !== null);
    expect(
      statusOf(broker, run.value.operation.operationId).resolved.engine,
    ).toBe('bash');
  });

  it('runs a spawn spec that names no mode', async () => {
    const { broker } = await harness();
    const run = await broker.run({
      session: managedHandle,
      requestId,
      spec: asSpec({ kind: 'spawn', program: process.execPath, args: [] }),
      waitMs: 0,
    });
    if (!run.ok) throw run.error;
    expect(run.value.operation.operationId).toMatch(/^op\./);
  });
});

describe('wait caps are reported', () => {
  it('names the applied window when io_run waits longer than one reply allows', async () => {
    const { broker } = await harness();
    const requestedMs = limits.operations.runWaitMaxMs * 60;
    const run = await broker.run({
      session: managedHandle,
      requestId,
      spec: spawnSpec(),
      waitMs: requestedMs,
    });
    if (!run.ok) throw run.error;
    expect(run.value.wait).toEqual({
      requestedMs,
      appliedMs: limits.operations.runWaitMaxMs,
      maxWaitMs: limits.operations.runWaitMaxMs,
      message: expect.stringContaining('capped'),
    });
  }, 15_000);

  it('names the applied window when io_wait asks for longer', async () => {
    const { broker } = await harness();
    const run = await broker.run({
      session: managedHandle,
      requestId,
      spec: spawnSpec(),
      waitMs: 0,
    });
    if (!run.ok) throw run.error;
    const requestedMs = limits.operations.runWaitMaxMs * 60;
    const waited = await broker.wait({
      session: managedHandle,
      operation: run.value.operation.operationId,
      maxWaitMs: requestedMs,
    });
    if (!waited.ok) throw waited.error;
    expect(waited.value.wait).toEqual({
      requestedMs,
      appliedMs: limits.operations.runWaitMaxMs,
      maxWaitMs: limits.operations.runWaitMaxMs,
      message: expect.stringContaining('capped'),
    });
  }, 15_000);

  it('says nothing when the requested wait already fits', async () => {
    const { broker } = await harness();
    const run = await broker.run({
      session: managedHandle,
      requestId,
      spec: spawnSpec(),
      waitMs: 5,
    });
    if (!run.ok) throw run.error;
    expect(run.value.wait).toBeUndefined();
  });
});

describe('stream direction text matches the validator', () => {
  it('advertises the direction each tool actually accepts', async () => {
    const { broker } = await harness();
    const selector = (direction: 'in' | 'out') =>
      ({
        operation: 'op.no-such-operation',
        streamNumber: 1,
        direction,
      }) as const;
    // Rust the broker's own refusal into the expectation: the direction it does
    // not refuse for is the one it accepts, and that must be the one the schema
    // advertises for that tool.
    const readIn = await broker.read({
      session: managedHandle,
      selector: selector('in'),
      cursor: 0,
      maxBytes: 8,
      decoder: 'utf-8',
    });
    const writeOut = await broker.write({
      session: managedHandle,
      selector: selector('out'),
      writeId: 'direction-probe',
      offset: 0,
      bytes: new Uint8Array([0x78]),
    });
    expect(readIn.ok).toBe(false);
    expect(writeOut.ok).toBe(false);
    if (readIn.ok || writeOut.ok) return;
    const refusedForDirection = (message: string) =>
      message.includes('direction only');
    const readAccepts = refusedForDirection(readIn.error.message)
      ? 'out'
      : 'in';
    const writeAccepts = refusedForDirection(writeOut.error.message)
      ? 'in'
      : 'out';
    expect(STREAM_DIRECTION_DESCRIPTION).toContain(
      `${readAccepts} for process output`,
    );
    expect(STREAM_DIRECTION_DESCRIPTION).toContain(
      `${writeAccepts} for process input`,
    );
  });
});

describe('io_explain shares the run defaults', () => {
  it('resolves a shell that names no engine or mode', async () => {
    const { broker } = await harness({
      shell: true,
      defaultShellEngine: () => 'bash',
    });
    const explained = await broker.explain({
      session: managedHandle,
      spec: asSpec({ kind: 'shell', script: 'printf hi' }),
    });
    if (!explained.ok) throw explained.error;
    expect(explained.value.kind).toBe('shell');
  });

  it('resolves a spawn that names no mode', async () => {
    const { broker } = await harness();
    const explained = await broker.explain({
      session: managedHandle,
      spec: asSpec({ kind: 'spawn', program: process.execPath, args: ['-v'] }),
    });
    if (!explained.ok) throw explained.error;
    expect(explained.value.kind).toBe('spawn');
  });

  it('fills a pipeline stage that names no mode', () => {
    const spec = asSpec({
      kind: 'pipeline',
      stages: [{ kind: 'spawn', program: 'node', args: ['-v'] }],
    });
    const filled = applySpecDefaults(spec, undefined) as unknown as {
      stages: Array<{ mode?: string }>;
    };
    expect(filled.stages[0]?.mode).toBe('bytes');
  });
});
