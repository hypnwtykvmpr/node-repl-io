/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { MANAGED_IO_METHOD_CAPABILITY } from './kernel-io-bridge.js';

/**
 * The bridge must never answer "not implemented" without naming what is
 * missing. The table is exhaustive by type, so this walks the contract's own
 * union: adding a method there without a capability here fails the build, and
 * adding one without a dispatch branch now still names the method.
 */
describe('managed I/O method coverage', () => {
  it('names a capability for every method the contract declares', () => {
    const contract = readFileSync(
      new URL('./kernel-io-contract.ts', import.meta.url),
      'utf8',
    );
    const start = contract.indexOf('export type ManagedIoMethod =');
    expect(start).toBeGreaterThan(-1);
    const body = contract.slice(start, contract.indexOf(';', start));
    const methods = [...body.matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]);
    expect(methods.length).toBeGreaterThan(20);
    expect(Object.keys(MANAGED_IO_METHOD_CAPABILITY).sort()).toEqual(
      methods.sort(),
    );
    for (const [method, capability] of Object.entries(
      MANAGED_IO_METHOD_CAPABILITY,
    )) {
      expect(typeof capability).toBe('string');
      expect(capability).toMatch(/^(js|io)\./);
      expect(method.length).toBeGreaterThan(2);
    }
  });

  it('refuses an unhandled method by name, not with a generic sentence', () => {
    const source = readFileSync(
      new URL('./kernel-io-bridge.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toContain(
      "unavailable('This managed I/O method is not implemented.')",
    );
    expect(source).toContain('is not implemented by this kernel.');
    expect(source).toMatch(/MANAGED_IO_METHOD_CAPABILITY\[method\]/);
  });
});
