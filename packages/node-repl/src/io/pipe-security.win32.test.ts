/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  callDrainControlEndpoint,
  DrainControlUnavailableError,
  openDrainControlTransport,
  readDrainControlEndpoint,
} from './drain-control-transport.js';
import { NativeProcessBackend } from './native-process-backend.js';
import type { OwnershipBootstrap } from './native-ownership.js';
import type { Owner } from './types.js';

const secureNodePipe = async (name: string) =>
  (await import('./pipe-security.js')).secureNodePipe(name);

/**
 * Reads each pipe's DACL as SDDL with its own P/Invoke, independent of the
 * addon under test. Opening a pipe is a client connection, so every read
 * costs the server one short-lived connection.
 */
const READER = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PipeDacl {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr attributes, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr memory);
  [DllImport("advapi32.dll")]
  static extern uint GetSecurityInfo(IntPtr handle, int type, uint information, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr descriptor, uint revision, uint information, out IntPtr text, IntPtr length);
  public static string Read(string name) {
    IntPtr handle = CreateFileW(name, 0x20000, 0, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (handle == new IntPtr(-1)) return "open-error " + Marshal.GetLastWin32Error();
    try {
      IntPtr descriptor;
      uint status = GetSecurityInfo(handle, 6, 4, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor);
      if (status != 0) return "read-error " + status;
      IntPtr text;
      bool converted = ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, 4, out text, IntPtr.Zero);
      LocalFree(descriptor);
      if (!converted) return "convert-error " + Marshal.GetLastWin32Error();
      string sddl = Marshal.PtrToStringUni(text);
      LocalFree(text);
      return sddl;
    } finally {
      CloseHandle(handle);
    }
  }
}
'@
[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($name in ($env:PIPE_DACL_NAMES -split '\|')) {
  $sddl = [PipeDacl]::Read($name)
  if (!$sddl.StartsWith('D:')) { throw $sddl }
  $sddl
}
`;

function readPipeDacls(names: readonly string[]): {
  readonly user: string;
  readonly dacls: readonly string[];
} {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(READER, 'utf16le').toString('base64'),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, PIPE_DACL_NAMES: names.join('|') },
      timeout: 60_000,
    },
  );
  const lines = result.stdout.trim().split(/\r?\n/);
  if (result.status !== 0 || lines.length !== names.length + 1) {
    throw new Error(
      `the DACL reader failed: ${result.stderr || result.stdout}`,
    );
  }
  return {
    user: lines[0]!,
    dacls: lines.slice(1).map((line) => canonicalDacl(line, lines[0]!)),
  };
}

/** libuv's UV_PIPE_PENDING_INSTANCES for a named-pipe server. */
const PENDING_INSTANCES = 4;

function canonicalDacl(sddl: string, user: string): string {
  // Windows can render the local RID-500 account as LA.
  return /^S-1-5-21-\d+-\d+-\d+-500$/.test(user)
    ? sddl.replace(';;;LA)', `;;;${user})`)
    : sddl;
}

const privateDacl = (user: string) => `D:P(A;;FA;;;${user})(A;;FA;;;SY)`;

const pipeName = (tag: string) =>
  `\\\\.\\pipe\\node-repl-io-test-${tag}-${randomBytes(8).toString('hex')}`;

const owner: Owner = {
  hostId: 'host',
  brokerInstance: 'broker',
  sessionId: 'session',
  generation: 1,
};

/** A bootstrap that never launches anything: the claim is where it looks. */
function claimOnlyBootstrap(
  claim: (input: { args: readonly string[] }) => unknown,
  extra: Partial<OwnershipBootstrap> = {},
): OwnershipBootstrap {
  return {
    kind: 'native',
    build: {
      version: '0.0.0',
      target: 'win32',
      arch: 'x64',
      targetTriple: 'x86_64-pc-windows-msvc',
      nodeApiFloor: 8,
    },
    manifest: {
      target: 'win32',
      arch: 'x64',
      nodeApiFloor: 8,
      buildVersion: '0.0.0',
      protocolVersion: '1.0',
      addon: { file: 'ownership.node', sha256: 'a'.repeat(64) },
      worker: {
        file: 'node-repl-io-worker.exe',
        sha256: 'b'.repeat(64),
        kind: 'native-worker',
      },
      runtime: { msvc: 'dynamic' },
    },
    workerPath: 'claim-only-worker',
    claim,
    start: () => ({ ok: false, message: 'never started' }),
    revoke: () => null,
    snapshot: () => null,
    close: () => null,
    subscribe: () => () => undefined,
    stats: () => ({
      activeEntries: 0,
      pendingLaunches: 0,
      nativeUsers: 0,
      intake: true,
    }),
    monotonicMillis: () => Date.now(),
    ...extra,
  } as unknown as OwnershipBootstrap;
}

function startWorker(bootstrap: OwnershipBootstrap): Promise<void> {
  const backend = new NativeProcessBackend({ owner, bootstrap });
  backend.claim(owner, 'pipe-1', 'req-pipe-1', new AbortController().signal);
  return (backend as unknown as { startWorker(): Promise<void> }).startWorker();
}

const value = (args: readonly string[], flag: string) =>
  args[args.indexOf(flag) + 1] ?? '';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('Node-created named pipes', () => {
  it('give the worker pipes a private DACL before the worker is launched', async () => {
    let seen: ReturnType<typeof readPipeDacls> | undefined;
    const attempt = startWorker(
      claimOnlyBootstrap((input) => {
        seen = readPipeDacls([
          value(input.args, '--ipc-control'),
          value(input.args, '--ipc-data'),
        ]);
        return { ok: false, message: 'inspected' };
      }),
    );
    await expect(attempt).rejects.toMatchObject({
      code: 'BACKEND_UNAVAILABLE',
    });
    expect(seen).toBeDefined();
    expect(seen!.dacls).toEqual([
      privateDacl(seen!.user),
      privateDacl(seen!.user),
    ]);
  }, 120_000);

  it('refuses to launch a worker on pipes it could not secure', async () => {
    const claim = vi.fn(() => ({ ok: true, token: 'never' }));
    const attempt = startWorker(
      claimOnlyBootstrap(claim, {
        securePipe: () => ({
          ok: false,
          code: 'PIPE_SECURITY_FAILED',
          message: 'synthetic refusal',
        }),
      }),
    );
    await expect(attempt).rejects.toMatchObject({
      code: 'BACKEND_UNAVAILABLE',
      phase: 'launch',
    });
    expect(claim).not.toHaveBeenCalled();
  });

  it('gives the drain control endpoint a private DACL and keeps serving it', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pipe-security-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const transport = await openDrainControlTransport({
      directory,
      installationId: 'installation',
      brokerInstance: 'broker',
      installationLifetimeOwned: true,
      resultMaxBytes: 1_048_576,
      requestMaxBytes: 65_536,
      dispatch: async () => ({ content: [{ type: 'text', text: 'status' }] }),
    });
    cleanups.push(async () => {
      await transport.close();
    });
    const endpoint = await readDrainControlEndpoint(directory);
    const { user, dacls } = readPipeDacls([endpoint.endpoint]);
    expect(dacls).toEqual([privateDacl(user)]);
    await expect(
      callDrainControlEndpoint(
        endpoint,
        { id: 'r1', method: 'drain_status', params: {} },
        { timeoutMs: 30_000 },
      ),
    ).resolves.toEqual({ content: [{ type: 'text', text: 'status' }] });
    // libuv keeps a few pending instances and makes a new one for each
    // accepted connection. Serve more connections than it ever has pending,
    // then read the descriptor again: the instances made after securing carry
    // it too, because it belongs to the pipe's name.
    for (let index = 0; index < PENDING_INSTANCES * 2; index += 1) {
      await callDrainControlEndpoint(
        endpoint,
        { id: `again-${index}`, method: 'drain_status', params: {} },
        { timeoutMs: 30_000 },
      );
    }
    expect(readPipeDacls([endpoint.endpoint]).dacls).toEqual([
      privateDacl(user),
    ]);
  }, 120_000);

  it('does not open the drain control endpoint where pipes cannot be secured', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pipe-security-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    vi.stubEnv('NATIVE_IO_DEVELOPMENT_ROOT', path.join(directory, 'no-addon'));
    cleanups.push(() => {
      vi.unstubAllEnvs();
    });
    const failure = await openDrainControlTransport({
      directory,
      installationId: 'installation',
      brokerInstance: 'broker',
      installationLifetimeOwned: true,
      resultMaxBytes: 1_048_576,
      requestMaxBytes: 65_536,
      dispatch: async () => ({ content: [{ type: 'text', text: 'status' }] }),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DrainControlUnavailableError);
    expect(failure).toMatchObject({ certainty: 'proved' });
    // Nothing was created: no control directory, no record, no listener.
    expect(await readdir(directory)).toEqual([]);
  }, 120_000);

  it('keeps a secured pipe usable by the same user', async () => {
    const name = pipeName('usable');
    const server = net.createServer((socket) => socket.pipe(socket));
    server.on('error', () => undefined);
    await new Promise<void>((resolve) => server.listen(name, resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const secured = await secureNodePipe(name);
    expect(secured).toMatchObject({ ok: true });
    const { user, dacls } = readPipeDacls([name]);
    expect(dacls).toEqual([privateDacl(user)]);
    expect(secured.ok ? canonicalDacl(secured.sddl, user) : false).toBe(
      privateDacl(user),
    );
    const client = net.connect(name);
    await once(client, 'connect');
    client.end('echo');
    const chunks: Buffer[] = [];
    for await (const chunk of client) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('echo');
  }, 120_000);

  it('refuses a pipe served by another process and leaves it unchanged', async () => {
    const name = pipeName('foreign');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `require('node:net').createServer(() => undefined).listen(process.argv[1], () => console.log('ready'))`,
        name,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    cleanups.push(() => {
      child.kill();
    });
    await once(child.stdout!, 'data');
    const before = readPipeDacls([name]).dacls;
    const secured = await secureNodePipe(name);
    expect(secured).toMatchObject({ ok: false });
    expect(!secured.ok && secured.detail).toContain('another process');
    expect(readPipeDacls([name]).dacls).toEqual(before);
  }, 120_000);
});
