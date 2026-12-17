/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

import {
  captureSessionKernel,
  createProcessTreeService,
  sessionKernelExitObserver,
  parseProcessTreeSpec,
  PROCESS_TREE_MAX_NODES,
} from './process-tree.js';
import type { ProcessTreeSnapshotCall } from './native-ownership.js';

const node = {
  pid: 100,
  parentPid: 4,
  parentLink: 'root' as const,
  createdAt: 1_700_000_000_000,
  imageName: 'node.exe',
  depth: 0,
  imagePath: 'C:/node.exe',
  commandLine: { unavailable: 'access-denied' as const },
};

function native(call: (spec: unknown) => unknown): ProcessTreeSnapshotCall {
  return (specJson: string) => JSON.stringify(call(JSON.parse(specJson)));
}

describe('session kernel recovery proof', () => {
  it('proves exit when the snapshot omits the kernel and signal zero reports no process', () => {
    const snapshot = vi.fn(() => ({
      ok: true,
      value: { nodes: [], snapshotAt: 1_700_000_001_000, truncated: false },
    }));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      // Node reports the native process-not-found result as ESRCH.
      throw Object.assign(new Error('PROCESS_NOT_FOUND'), { code: 'ESRCH' });
    });
    try {
      const exited = sessionKernelExitObserver(
        createProcessTreeService(native(snapshot)),
      );
      expect(exited({ pid: node.pid, createdAt: node.createdAt })).toBe(true);
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(kill.mock.calls).toEqual(
        process.platform === 'win32'
          ? [[node.pid, 0]]
          : [
              [-node.pid, 0],
              [node.pid, 0],
            ],
      );
    } finally {
      kill.mockRestore();
    }
  });
  it('captures only the broker’s observed child and requires a verified exit', () => {
    let code: string | null = null;
    const service = createProcessTreeService(
      native(() =>
        code === null
          ? {
              ok: true,
              value: {
                nodes: [{ ...node, pid: process.pid, parentPid: process.pid }],
                snapshotAt: 1_700_000_001_000,
                truncated: false,
              },
            }
          : { ok: false, error: { code, message: code } },
      ),
    );
    expect(captureSessionKernel(service, node.pid)).toBeNull();
    const identity = captureSessionKernel(service, process.pid);
    expect(identity).toEqual({ pid: process.pid, createdAt: node.createdAt });
    expect(sessionKernelExitObserver(service)(identity!)).toBe(false);
    code = 'PROCESS_NOT_FOUND';
    expect(sessionKernelExitObserver(service)(identity!)).toBe(false);
    code = 'NATIVE_ERROR';
    expect(sessionKernelExitObserver(service)(identity!)).toBe(false);
    expect(
      sessionKernelExitObserver(createProcessTreeService(undefined))(identity!),
    ).toBe(false);
  });
});

describe('process tree service', () => {
  it('forwards the declared request and returns the declared shape', () => {
    const seen: unknown[] = [];
    const service = createProcessTreeService(
      native((spec) => {
        seen.push(spec);
        return {
          ok: true,
          value: {
            nodes: [node],
            snapshotAt: 1_700_000_001_000,
            truncated: false,
          },
        };
      }),
    );
    const result = service.snapshot({
      rootPid: 100,
      rootCreatedAt: 1_700_000_000_000,
      imageName: 'node.exe',
      include: { imagePath: true, commandLine: true },
      maxNodes: 32,
    });
    expect(result).toMatchObject({ ok: true });
    expect(seen).toEqual([
      {
        rootPid: 100,
        rootCreatedAt: 1_700_000_000_000,
        imageName: 'node.exe',
        includeImagePath: true,
        includeCommandLine: true,
        maxNodes: 32,
      },
    ]);
    if (!result.ok) throw result.error;
    expect(result.result.nodes[0]).toMatchObject({
      pid: 100,
      parentPid: 4,
      parentLink: 'root',
      depth: 0,
      imageName: 'node.exe',
    });
    expect(result.result.truncated).toBe(false);
    expect(result.result.snapshotAt).toBe(1_700_000_001_000);
  });

  it('refuses undeclared or unbounded arguments before the native call', () => {
    let called = 0;
    const service = createProcessTreeService(() => {
      called += 1;
      return '{}';
    });
    for (const input of [
      { rootPid: 0 },
      { rootPid: -1 },
      { rootPid: 1.5 },
      { rootCreatedAt: 5 },
      { imageName: '' },
      { imageName: 'x'.repeat(261) },
      { maxNodes: 0 },
      { maxNodes: PROCESS_TREE_MAX_NODES + 1 },
      { include: { commandLine: 'yes' } },
      { include: { other: true } },
      { rootPid: 1, extra: true },
      'not-an-object',
    ])
      expect(service.snapshot(input)).toMatchObject({
        ok: false,
        error: { code: 'ARGUMENT_INVALID', capability: 'io.process.tree' },
      });
    expect(called).toBe(0);
  });

  it('keeps the two identity refusals distinct and maps the rest', () => {
    const refuse = (code: string) =>
      createProcessTreeService(
        native(() => ({
          ok: false,
          error: { code, message: `${code}: refused` },
        })),
      ).snapshot({ rootPid: 4 });
    expect(refuse('PROCESS_NOT_FOUND')).toMatchObject({
      ok: false,
      error: { code: 'PROCESS_NOT_FOUND', phase: 'lookup' },
    });
    expect(refuse('PROCESS_IDENTITY_STALE')).toMatchObject({
      ok: false,
      error: { code: 'PROCESS_IDENTITY_STALE', phase: 'lookup' },
    });
    expect(refuse('NATIVE_INVALID_ARGUMENT')).toMatchObject({
      ok: false,
      error: { code: 'ARGUMENT_INVALID' },
    });
    expect(refuse('NATIVE_UNSUPPORTED_PLATFORM')).toMatchObject({
      ok: false,
      error: { code: 'CAPABILITY_UNAVAILABLE', capability: 'io.process.tree' },
    });
    expect(refuse('SOMETHING_ELSE')).toMatchObject({
      ok: false,
      error: { code: 'NATIVE_ERROR' },
    });
  });

  it('refuses a malformed or unparsable native answer', () => {
    const broken = createProcessTreeService(() => 'not json').snapshot({});
    expect(broken).toMatchObject({
      ok: false,
      error: { code: 'NATIVE_ERROR' },
    });
    const wrong = createProcessTreeService(
      native(() => ({ ok: true, value: { nodes: [{ pid: 'x' }] } })),
    ).snapshot({});
    expect(wrong).toMatchObject({ ok: false, error: { code: 'NATIVE_ERROR' } });
  });

  it('stays explicitly unavailable without the provisioned export', () => {
    const service = createProcessTreeService(undefined);
    expect(service.supported).toBe(false);
    expect(service.detail).toContain('process_tree stays unavailable');
    expect(service.snapshot({})).toMatchObject({
      ok: false,
      error: { code: 'CAPABILITY_UNAVAILABLE', capability: 'io.process.tree' },
    });
  });

  it('parses a bare spec without inventing fields', () => {
    expect(parseProcessTreeSpec(undefined)).toEqual({});
    expect(parseProcessTreeSpec(null)).toEqual({});
    expect(parseProcessTreeSpec({ include: {} })).toEqual({});
    expect(
      parseProcessTreeSpec({ rootPid: 8, include: { imagePath: false } }),
    ).toEqual({ rootPid: 8 });
  });
});
