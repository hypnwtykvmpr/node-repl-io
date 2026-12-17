/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createExperimentalNodeReplMcpServer } from '../experimental-server.js';
import {
  DrainControlTransportError,
  DrainControlUnavailableError,
  openDrainControlTransport,
  readDrainControlEndpoint,
} from './drain-control-transport.js';

// The two ways the pipe-security capability can stand when drain control
// opens: missing (an addon without the export) or present and refusing.
const capability = vi.hoisted(() => ({
  unavailable: undefined as string | undefined,
}));

vi.mock('./pipe-security.js', () => ({
  nodePipeSecurityUnavailable: () => capability.unavailable,
  secureNodePipe: () => ({ ok: false, detail: 'synthetic refusal' }),
}));

const roots: string[] = [];

function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drain-pipe-security-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  capability.unavailable = undefined;
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

const transportOptions = (directory: string) => ({
  directory,
  installationId: 'installation',
  brokerInstance: 'broker',
  installationLifetimeOwned: true as const,
  resultMaxBytes: 1_048_576,
  requestMaxBytes: 65_536,
  dispatch: async () => ({ content: [{ type: 'text' as const, text: 'x' }] }),
});

function startServer(
  root: string,
  onControlUnavailable?: (reason: string) => void,
) {
  return createExperimentalNodeReplMcpServer(
    {
      cwd: root,
      homeDir: os.homedir(),
      tmpRootDir: path.join(root, 'kernels'),
      readableRoots: [root],
      moduleRoots: [path.join(root, 'vendor', 'node_modules')],
    },
    {
      stateDirectory: path.join(root, 'state'),
      nativeRoot: path.join(root, 'absent-native'),
      envBaseline: {},
      preloadCua: false,
      controlEnabled: true,
      ...(onControlUnavailable === undefined ? {} : { onControlUnavailable }),
    },
  );
}

describe('drain control where the addon cannot restrict pipes', () => {
  it('is not opened, and the server starts and says why', async () => {
    capability.unavailable =
      'the native addon cannot restrict named-pipe access';
    const root = fixture();
    const reported = vi.fn();
    const runtime = await startServer(root, reported);
    try {
      expect(runtime.controlTransport).toBeUndefined();
      expect(runtime.controlUnavailable).toContain(
        'drain control is unavailable',
      );
      expect(runtime.controlUnavailable).toContain('cannot restrict');
      expect(reported).toHaveBeenCalledExactlyOnceWith(
        runtime.controlUnavailable,
      );
      await expect(
        readDrainControlEndpoint(path.join(root, 'state')),
      ).rejects.toThrow();
    } finally {
      await runtime.dispose();
      await runtime.server.close();
    }
  }, 60_000);

  it('opens nothing at the transport', async () => {
    capability.unavailable =
      'the native addon cannot restrict named-pipe access';
    const directory = fixture();
    const failure = await openDrainControlTransport(
      transportOptions(directory),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DrainControlUnavailableError);
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});

describe('drain control when the addon is present but refuses to secure the pipe', () => {
  it('fails closed before publishing any endpoint record', async () => {
    const directory = fixture();
    const failure = await openDrainControlTransport(
      transportOptions(directory),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DrainControlTransportError);
    expect(failure).not.toBeInstanceOf(DrainControlUnavailableError);
    expect(failure).toMatchObject({ certainty: 'proved' });
    expect((failure as Error).message).toContain('could not be made private');
    expect((failure as Error).message).toContain('synthetic refusal');
    const control = path.join(directory, 'control-v1');
    const published = fs.existsSync(control) ? fs.readdirSync(control) : [];
    expect(published).toEqual([]);
  });

  it('stops the server from starting', async () => {
    const root = fixture();
    const reported = vi.fn();
    await expect(startServer(root, reported)).rejects.toThrow(
      'could not be made private',
    );
    expect(reported).not.toHaveBeenCalled();
  }, 60_000);
});
