/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  RELAY_LOCK_MODULE,
  buildRelayLock,
  generateRelayLockSource,
  parseLockIntegrities,
} from './generate-relay-lock.mjs';

const node = (name, version, manifest = {}, dependencies = {}) => [
  `${name}@${version}`,
  { name, version, manifest: { name, version, ...manifest }, dependencies },
];

describe('parseLockIntegrities', () => {
  it('reads the integrity of every package in a pnpm v9 lock', () => {
    const text = [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      '      a:',
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
      '',
      'packages:',
      '',
      "  '@s/c@1.0.0':",
      '    resolution: {integrity: sha512-CCC==}',
      "    engines: {node: '>=18'}",
      '',
      '  a@1.0.0:',
      '    resolution: {integrity: sha512-AAA==, tarball: https://example.invalid/a.tgz}',
      '    hasBin: true',
      '',
      'snapshots:',
      '',
      '  a@1.0.0:',
      '    dependencies:',
      '      b: 1.0.0',
      '',
    ].join('\n');
    expect(parseLockIntegrities(text)).toEqual(
      new Map([
        ['@s/c@1.0.0', 'sha512-CCC=='],
        ['a@1.0.0', 'sha512-AAA=='],
      ]),
    );
  });

  it('refuses a lock format it was not written for', () => {
    expect(() => parseLockIntegrities("lockfileVersion: '6.0'\n")).toThrow(
      /lockfileVersion/,
    );
  });
});

describe('buildRelayLock', () => {
  const integrities = new Map([
    ['a@1.0.0', 'sha512-A=='],
    ['b@1.0.0', 'sha512-B1=='],
    ['b@2.0.0', 'sha512-B2=='],
    ['@s/c@1.0.0', 'sha512-C=='],
  ]);
  const graph = {
    dependencies: { a: 'a@1.0.0', b: 'b@2.0.0' },
    nodes: new Map([
      node(
        'a',
        '1.0.0',
        {
          license: 'MIT',
          bin: 'cli.js',
          engines: { node: '>=18' },
          dependencies: { b: '^1.0.0', '@s/c': '1.0.0' },
          scripts: { postinstall: 'node setup.js' },
        },
        { b: 'b@1.0.0', '@s/c': '@s/c@1.0.0' },
      ),
      node('b', '1.0.0', { license: 'ISC' }),
      node('b', '2.0.0', { license: 'ISC' }),
      node('@s/c', '1.0.0', {
        peerDependencies: { b: '*' },
        peerDependenciesMeta: { b: { optional: true } },
        os: ['darwin'],
      }),
    ]),
  };

  it('hoists the qualified tree and nests only a conflicting version', () => {
    expect(buildRelayLock({ graph, integrities })).toEqual({
      name: 'qwen-desktop-relay-runtime',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': {
          name: 'qwen-desktop-relay-runtime',
          dependencies: { a: '1.0.0', b: '2.0.0' },
        },
        'node_modules/@s/c': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/@s/c/-/c-1.0.0.tgz',
          integrity: 'sha512-C==',
          os: ['darwin'],
          peerDependencies: { b: '*' },
          peerDependenciesMeta: { b: { optional: true } },
        },
        'node_modules/a': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
          integrity: 'sha512-A==',
          hasInstallScript: true,
          license: 'MIT',
          dependencies: { '@s/c': '1.0.0', b: '^1.0.0' },
          bin: { a: 'cli.js' },
          engines: { node: '>=18' },
        },
        'node_modules/a/node_modules/b': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/b/-/b-1.0.0.tgz',
          integrity: 'sha512-B1==',
          license: 'ISC',
        },
        'node_modules/b': {
          version: '2.0.0',
          resolved: 'https://registry.npmjs.org/b/-/b-2.0.0.tgz',
          integrity: 'sha512-B2==',
          license: 'ISC',
        },
      },
    });
  });

  it('fails when the qualified lock has no integrity for a package', () => {
    const partial = new Map(integrities);
    partial.delete('@s/c@1.0.0');
    expect(() => buildRelayLock({ graph, integrities: partial })).toThrow(
      '@s/c@1.0.0',
    );
  });
});

describe('qualified relay lock', () => {
  it('is the one generated from pnpm-lock.yaml and the installed tree', async () => {
    expect(fs.readFileSync(RELAY_LOCK_MODULE, 'utf8')).toBe(
      await generateRelayLockSource(),
    );
  }, 60_000);
});
