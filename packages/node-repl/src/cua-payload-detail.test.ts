/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { describeCuaPayload } from './experimental-server.js';
import { cuaPayloadTarget } from './cua-payload-pin.js';

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length > 0)
    rmSync(cleanups.pop()!, { recursive: true, force: true });
});

function fixtureSdk(withPayload: boolean) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cua-sdk-fixture-'));
  cleanups.push(root);
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: '@qwen-code/cua-sdk', version: '0.29.0' }),
  );
  if (withPayload) {
    const target = cuaPayloadTarget(process.platform, process.arch)!;
    const directory = path.join(root, '.native', target.cacheKey);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, target.library), 'fixture');
    writeFileSync(path.join(directory, target.runtime), 'fixture');
  }
  return root;
}

describe('the desktop capability detail names the CUA payload', () => {
  it('reports a packaged payload as present from the packaged location', () => {
    const detail = describeCuaPayload({
      preloadCua: true,
      sdkPackageRoot: fixtureSdk(true),
    });
    expect(detail).toContain('payload: present');
    expect(detail).toContain('packaged');
  });

  it('reports a missing payload as missing', () => {
    // A version with no cache entry and no packaged payload is the missing
    // case, even on a host that happens to cache a payload for another version.
    const detail = describeCuaPayload({
      preloadCua: true,
      sdkPackageRoot: fixtureSdk(false),
      sdkVersion: '0.0.0-fixture',
    });
    expect(detail).toContain('payload: missing');
  });
});
