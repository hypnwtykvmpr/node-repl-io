/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_HUB_URL,
  chooseClientStateRoot,
  chooseSetupShape,
  defaultStateRoot,
  hubUrlFrom,
  isLoopbackUrl,
  localHubConflict,
  stdioEnvFor,
} from '../../scripts/setup-state.mjs';

const HOME = '/home/probe';

describe('default state root', () => {
  it('resolves each platform the way the server does', () => {
    // The win32 flavour joins with backslashes, which is the point of passing
    // the platform in rather than inheriting the host's rules.
    expect(defaultStateRoot({ LOCALAPPDATA: 'C:/l' }, 'win32', HOME)).toBe(
      'C:\\l\\node-repl-io',
    );
    expect(defaultStateRoot({}, 'darwin', HOME)).toBe(
      '/home/probe/Library/Application Support/node-repl-io',
    );
    expect(defaultStateRoot({ XDG_STATE_HOME: '/x' }, 'linux', HOME)).toBe(
      '/x/node-repl-io',
    );
  });

  it('lets a declared root win over every platform default', () => {
    expect(
      defaultStateRoot(
        { NODE_REPL_IO_STATE_DIR: '/declared', LOCALAPPDATA: '/l' },
        'linux',
        HOME,
      ),
    ).toBe('/declared');
  });
});

describe('client state root choice', () => {
  it('leaves a free default root alone', () => {
    const choice = chooseClientStateRoot({
      clientName: 'crush',
      root: '/d/node-repl-io',
      sharedRootInUse: false,
      env: {},
    });
    expect(choice).toEqual({
      root: '/d/node-repl-io',
      isolated: false,
      reason: 'free',
    });
  });

  it('gives the client its own root when another server owns the default', () => {
    const choice = chooseClientStateRoot({
      clientName: 'crush',
      root: '/d/node-repl-io',
      sharedRootInUse: true,
      env: {},
    });
    expect(choice.isolated).toBe(true);
    expect(choice.root).toBe('/d/node-repl-io-crush');
    expect(choice.root).not.toBe('/d/node-repl-io');
  });

  it('honours an explicitly declared root even when the default is in use', () => {
    const choice = chooseClientStateRoot({
      clientName: 'crush',
      root: '/d/node-repl-io',
      sharedRootInUse: true,
      env: { NODE_REPL_IO_STATE_DIR: '/mine' },
      platform: 'linux',
    });
    expect(choice).toEqual({
      root: '/mine',
      isolated: false,
      reason: 'declared',
    });
  });
});

describe('stdio entry environment', () => {
  it('carries the isolated root only when the choice is isolated', () => {
    expect(
      stdioEnvFor(
        { root: '/d/node-repl-io-crush', isolated: true },
        { NODE_REPL_IO_BYTE_PATH: 'rust' },
      ),
    ).toEqual({
      NODE_REPL_IO_BYTE_PATH: 'rust',
      NODE_REPL_IO_STATE_DIR: '/d/node-repl-io-crush',
    });
    expect(
      stdioEnvFor(
        { root: '/d/node-repl-io', isolated: false },
        { NODE_REPL_IO_BYTE_PATH: 'rust' },
      ),
    ).toEqual({ NODE_REPL_IO_BYTE_PATH: 'rust' });
  });
});

describe('hub URL inputs', () => {
  it('takes --hub first, then the documented env name, then the default route', () => {
    expect(hubUrlFrom({ hubArg: 'http://host:9000', env: {} })).toBe(
      'http://host:9000',
    );
    expect(
      hubUrlFrom({
        hubArg: null,
        env: { NODE_REPL_IO_HUB_URL: 'http://env:9100' },
      }),
    ).toBe('http://env:9100');
    expect(hubUrlFrom({ hubArg: null, env: {} })).toBe(DEFAULT_HUB_URL);
  });

  it('prefers the argument over the environment', () => {
    expect(
      hubUrlFrom({
        hubArg: 'http://arg:9200',
        env: { NODE_REPL_IO_HUB_URL: 'http://env:9100' },
      }),
    ).toBe('http://arg:9200');
  });

  it('trims a trailing slash so routes concatenate', () => {
    expect(hubUrlFrom({ hubArg: 'http://host:9000/', env: {} })).toBe(
      'http://host:9000',
    );
    expect(
      hubUrlFrom({
        hubArg: null,
        env: { NODE_REPL_IO_HUB_URL: 'http://env:9100//' },
      }),
    ).toBe('http://env:9100');
  });

  it('names the documented default route', () => {
    expect(DEFAULT_HUB_URL).toBe('http://127.0.0.1:8790');
  });
});

describe('setup shape', () => {
  const base = {
    clientName: 'crush',
    env: {},
    defaultRoot: '/d/node-repl-io',
  };

  it('prefers the hub route when a hub already serves node-repl', () => {
    expect(
      chooseSetupShape({
        ...base,
        hubServing: true,
        hubIsLoopback: true,
        wantsLocal: false,
      }),
    ).toEqual({ kind: 'hub' });
  });

  it('keeps a named but unreachable hub as unverified', () => {
    expect(
      chooseSetupShape({
        ...base,
        hubServing: false,
        hubIsLoopback: true,
        wantsLocal: false,
        hubRequested: true,
      }),
    ).toEqual({ kind: 'hub', unverified: true });
  });

  it('honors local mode with an unreachable named hub', () => {
    expect(
      chooseSetupShape({
        ...base,
        hubServing: false,
        hubIsLoopback: true,
        wantsLocal: true,
        hubRequested: true,
      }),
    ).toEqual({ kind: 'local', reason: 'free' });
  });

  it('prints a local entry when no hub serves node-repl', () => {
    expect(
      chooseSetupShape({
        ...base,
        hubServing: false,
        hubIsLoopback: false,
        wantsLocal: false,
      }),
    ).toMatchObject({ kind: 'local' });
  });

  // F1: the probe result reaches the local decision. Before the fix, --local
  // skipped the probe, so this case silently took the shared default root.
  it('gives an explicit local server an isolated root on a hub machine', () => {
    expect(
      chooseSetupShape({
        ...base,
        hubServing: true,
        hubIsLoopback: true,
        wantsLocal: true,
      }),
    ).toMatchObject({ kind: 'local-isolated', root: '/d/node-repl-io-crush' });
  });

  // M3: a remote hub does not own this machine's default root.
  it('does not isolate a local server for a remote hub', () => {
    expect(
      chooseSetupShape({
        ...base,
        hubServing: true,
        hubIsLoopback: false,
        wantsLocal: true,
      }),
    ).toMatchObject({ kind: 'local', reason: 'free' });
  });

  it('keeps a declared root for an explicit local server', () => {
    expect(
      chooseSetupShape({
        ...base,
        hubServing: true,
        hubIsLoopback: true,
        wantsLocal: true,
        env: { NODE_REPL_IO_STATE_DIR: '/mine' },
        platform: 'linux',
      }),
    ).toEqual({ kind: 'local', reason: 'declared', declaredRoot: '/mine' });
  });
});

describe('hub/local exclusivity', () => {
  it('refuses --hub together with --local', () => {
    expect(
      localHubConflict({ hubArg: 'http://127.0.0.1:8790', wantsLocal: true }),
    ).toContain('Pass one');
  });

  it('allows either flag on its own', () => {
    expect(
      localHubConflict({ hubArg: 'http://127.0.0.1:8790', wantsLocal: false }),
    ).toBeNull();
    expect(localHubConflict({ hubArg: null, wantsLocal: true })).toBeNull();
  });
});

describe('loopback detection', () => {
  it('recognises this machine and nothing else', () => {
    expect(isLoopbackUrl('http://127.0.0.1:8790')).toBe(true);
    expect(isLoopbackUrl('http://localhost:8790')).toBe(true);
    expect(isLoopbackUrl('http://10.0.0.5:8790')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);
  });
});

describe('stdio entry environment', () => {
  it('carries the isolated root only when the choice is isolated', () => {
    expect(
      stdioEnvFor(
        { root: '/d/node-repl-io-crush', isolated: true },
        { NODE_REPL_IO_BYTE_PATH: 'rust' },
      ),
    ).toEqual({
      NODE_REPL_IO_BYTE_PATH: 'rust',
      NODE_REPL_IO_STATE_DIR: '/d/node-repl-io-crush',
    });
    expect(
      stdioEnvFor(
        { root: '/d/node-repl-io', isolated: false },
        { NODE_REPL_IO_BYTE_PATH: 'rust' },
      ),
    ).toEqual({ NODE_REPL_IO_BYTE_PATH: 'rust' });
  });

  // M2: a declared root is written into the local entry, not left implicit.
  it('writes a declared root into a local entry', () => {
    expect(
      stdioEnvFor(
        { isolated: false },
        { NODE_REPL_IO_BYTE_PATH: 'rust' },
        '/mine',
      ),
    ).toEqual({
      NODE_REPL_IO_BYTE_PATH: 'rust',
      NODE_REPL_IO_STATE_DIR: '/mine',
    });
  });
});
