/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isRelayHome } from './cli.js';
import { DESKTOP_RELAY_CUA_SDK_VERSION } from './constants.js';
import { QUALIFIED_RELAY_LOCK } from './qualified-relay-lock.js';
import {
  readRelayInstallProblems,
  relayHomeManifest,
  relayInstallProblems,
  seedRelayHome,
  type RelayLockfile,
} from './relay-lock.js';

const homes: string[] = [];

function home(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-lock-'));
  homes.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of homes.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const qualified: RelayLockfile = {
  name: 'qwen-desktop-relay-runtime',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': {
      name: 'qwen-desktop-relay-runtime',
      dependencies: { a: '1.0.0', '@qwen-code/cua-sdk': '0.29.0' },
    },
    'node_modules/a': {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
      integrity: 'sha512-A==',
    },
    'node_modules/@qwen-code/cua-sdk': {
      version: '0.29.0',
      resolved:
        'https://registry.npmjs.org/@qwen-code/cua-sdk/-/cua-sdk-0.29.0.tgz',
      integrity: 'sha512-SDK==',
    },
    'node_modules/a/node_modules/b': {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/b/-/b-1.0.0.tgz',
      integrity: 'sha512-B==',
    },
  },
};

/** What npm writes after installing the relay into a seeded home. */
function installed(
  extra: Record<string, Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    name: 'qwen-desktop-relay-runtime',
    lockfileVersion: 3,
    requires: true,
    packages: {
      ...qualified.packages,
      '': {
        name: 'qwen-desktop-relay-runtime',
        dependencies: {
          ...qualified.packages['']!.dependencies,
          '@qwen-code/node-repl-mcp': 'file:../build',
        },
      },
      'node_modules/@qwen-code/node-repl-mcp': {
        version: '0.1.5',
        resolved: 'file:../build',
      },
      ...extra,
    },
  };
}

describe('relayInstallProblems', () => {
  it('accepts an install made only of qualified packages', () => {
    expect(relayInstallProblems(installed(), qualified)).toEqual([]);
  });

  it('accepts a qualified package placed elsewhere in the tree', () => {
    const tree = installed({
      'node_modules/@qwen-code/node-repl-mcp/node_modules/b': {
        version: '1.0.0',
        integrity: 'sha512-B==',
      },
    });
    expect(relayInstallProblems(tree, qualified)).toEqual([]);
  });

  it('names a package outside the qualified lock', () => {
    expect(
      relayInstallProblems(
        installed({
          'node_modules/@qwen-code/node-repl-mcp/node_modules/c': {
            version: '3.0.0',
            integrity: 'sha512-C==',
          },
        }),
        qualified,
      ),
    ).toEqual([
      'node_modules/@qwen-code/node-repl-mcp/node_modules/c: c@3.0.0 is not in the qualified lock',
    ]);
  });

  it('names a qualified name at another version or with another integrity', () => {
    expect(
      relayInstallProblems(
        installed({
          'node_modules/a': { version: '1.0.1', integrity: 'sha512-A==' },
          'node_modules/a/node_modules/b': {
            version: '1.0.0',
            integrity: 'sha512-other==',
          },
        }),
        qualified,
      ),
    ).toEqual([
      'node_modules/a: a@1.0.1 is not in the qualified lock',
      'node_modules/a/node_modules/b: b@1.0.0 has integrity sha512-other==, qualified sha512-B==',
    ]);
  });

  it('refuses a linked, bundled or integrity-less package', () => {
    const tree = installed({
      'node_modules/a': { version: '1.0.0', link: true, resolved: '../a' },
      'node_modules/a/node_modules/b': { version: '1.0.0', inBundle: true },
    });
    expect(relayInstallProblems(tree, qualified)).toEqual([
      'node_modules/a: a@1.0.0 is linked, not installed from the registry',
      'node_modules/a/node_modules/b: b@1.0.0 has integrity (none), qualified sha512-B==',
    ]);
  });

  it('requires every qualified top-level dependency and the relay package', () => {
    const tree = installed() as { packages: Record<string, unknown> };
    delete tree.packages['node_modules/@qwen-code/cua-sdk'];
    delete tree.packages['node_modules/@qwen-code/node-repl-mcp'];
    expect(relayInstallProblems(tree, qualified)).toEqual([
      'node_modules/@qwen-code/cua-sdk is missing; qualified @qwen-code/cua-sdk@0.29.0',
      'node_modules/@qwen-code/node-repl-mcp is missing',
    ]);
  });

  it('refuses a lock it cannot read', () => {
    expect(relayInstallProblems(undefined, qualified)).toEqual([
      'package-lock.json is missing or not an npm v3 lock',
    ]);
    expect(
      relayInstallProblems({ lockfileVersion: 2, packages: {} }, qualified),
    ).toEqual(['package-lock.json is missing or not an npm v3 lock']);
  });
});

describe('seedRelayHome', () => {
  it('writes the qualified manifest and lock over a previous install', () => {
    const relayHome = home();
    fs.writeFileSync(
      path.join(relayHome, 'package.json'),
      JSON.stringify({
        name: 'qwen-desktop-relay-runtime',
        dependencies: { stale: '1.0.0' },
      }),
    );
    fs.writeFileSync(path.join(relayHome, 'package-lock.json'), '{}');
    seedRelayHome(relayHome, qualified);
    expect(
      JSON.parse(fs.readFileSync(path.join(relayHome, 'package.json'), 'utf8')),
    ).toEqual(relayHomeManifest(qualified));
    expect(
      JSON.parse(
        fs.readFileSync(path.join(relayHome, 'package-lock.json'), 'utf8'),
      ),
    ).toEqual(qualified);
    expect(isRelayHome(relayHome)).toBe(true);
    expect(readRelayInstallProblems(relayHome, qualified)).toEqual([
      'node_modules/@qwen-code/node-repl-mcp is missing',
    ]);
  });

  it('reports a home without a lock', () => {
    expect(readRelayInstallProblems(home(), qualified)).toEqual([
      'package-lock.json is missing or not an npm v3 lock',
    ]);
  });
});

describe('QUALIFIED_RELAY_LOCK', () => {
  it('pins every runtime dependency of this package at the top level', () => {
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { dependencies: Record<string, string> };
    const root = QUALIFIED_RELAY_LOCK.packages['']!.dependencies!;
    expect(Object.keys(root).sort()).toEqual(
      Object.keys(manifest.dependencies).sort(),
    );
    for (const [name, version] of Object.entries(root)) {
      expect(
        QUALIFIED_RELAY_LOCK.packages[`node_modules/${name}`]?.version,
      ).toBe(version);
    }
    expect(root['@qwen-code/cua-sdk']).toBe(DESKTOP_RELAY_CUA_SDK_VERSION);
    expect(relayHomeManifest().dependencies).toEqual(root);
    for (const [location, entry] of Object.entries(
      QUALIFIED_RELAY_LOCK.packages,
    )) {
      if (location === '') continue;
      expect(entry.integrity, location).toMatch(/^sha512-/);
      expect(entry.resolved, location).toMatch(
        /^https:\/\/registry\.npmjs\.org\//,
      );
    }
  });
});
