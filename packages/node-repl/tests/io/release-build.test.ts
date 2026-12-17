/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { rebuildDirectories } from '../../scripts/release-build.mjs';

describe('release build reproducibility passes', () => {
  it('keeps the two passes in different directories when --out is set', () => {
    const { outA, outB } = rebuildDirectories('/tmp/release-out') as {
      outA: string;
      outB: string;
    };
    // Two passes that share a directory compare a build with itself.
    expect(outA).not.toBe(outB);
    expect(path.dirname(outA)).toBe(path.resolve('/tmp/release-out'));
    expect(path.dirname(outB)).toBe(path.resolve('/tmp/release-out'));
  });

  it('keeps the default passes apart as well', () => {
    const { outA, outB } = rebuildDirectories(null) as {
      outA: string;
      outB: string;
    };
    expect(outA).not.toBe(outB);
    expect(path.basename(outA)).toBe('rebuild-a');
    expect(path.basename(outB)).toBe('rebuild-b');
  });
});
