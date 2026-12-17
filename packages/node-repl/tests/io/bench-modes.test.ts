/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const scripts = path.resolve(here, '..', '..', 'scripts');
const read = (name: string): string =>
  fs.readFileSync(path.join(scripts, name), 'utf8');

describe('benchmark producers only advertise what they can produce', () => {
  it('does not offer a workload mode without a workload manifest', () => {
    const bench = read('bench-io.mjs');
    // benchmarks/io-workloads.json never existed in this repository, so the
    // mode and its manifest loader are gone rather than failing at run time.
    expect(bench).not.toContain('io-workloads.json');
    expect(bench).not.toContain("'--workload'");
  });

  it('does not offer a paired mode that compares the broker with itself', () => {
    const bench = read('bench-io.mjs');
    expect(bench).not.toContain("'--paired'");
    expect(bench).not.toContain('legacyVariant');
  });

  it('records why those two criteria have no producer', () => {
    const collection = read('check-io-collection.mjs');
    expect(collection).not.toContain('bench-io.mjs --paired');
    expect(collection).not.toContain('bench-io.mjs --workload');
    expect(collection).toMatch(/PERF-01[\s\S]{0,200}no workload manifest/);
    expect(collection).toMatch(/PERF-02[\s\S]{0,200}no legacy build/);
  });
});
