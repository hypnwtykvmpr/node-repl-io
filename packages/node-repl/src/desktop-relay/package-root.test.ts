/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';

import { relayInstallArgs, runDesktopRelayCommand } from './cli.js';
import { DESKTOP_RELAY_CUA_SDK_VERSION } from './constants.js';
import { packageRoot } from './runtime.js';

describe('desktop-relay install source', () => {
  it('defaults to the package this relay runs from, not an npm name', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8'),
    ) as { name: string };
    expect(manifest.name).toBe('@qwen-code/node-repl-mcp');
  });

  it('refuses a CUA SDK version other than the qualified one before installing', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await expect(
        runDesktopRelayCommand(['install', '--cua-sdk-version', '9.9.9']),
      ).resolves.toBe(1);
      expect(
        stderr.mock.calls.map(([chunk]) => String(chunk)).join(''),
      ).toContain(
        `qualified @qwen-code/cua-sdk ${DESKTOP_RELAY_CUA_SDK_VERSION}`,
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('copies a local package instead of linking it', () => {
    expect(relayInstallArgs('/relay', packageRoot(), '1.0.0')).toEqual(
      expect.arrayContaining(['--install-links', packageRoot()]),
    );
  });

  it('keeps a copied install resolvable after its source is removed', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-links-'));
    try {
      const source = path.join(scratch, 'source');
      const prefix = path.join(scratch, 'prefix');
      fs.mkdirSync(source);
      fs.mkdirSync(prefix);
      fs.writeFileSync(
        path.join(source, 'package.json'),
        JSON.stringify({ name: 'relay-links-fixture', version: '1.0.0' }),
      );
      const args = relayInstallArgs(prefix, source, '0.0.0').filter(
        (arg) => !arg.startsWith('@qwen-code/cua-sdk@'),
      );
      const npm = spawnSync(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        [...args, '--offline'],
        { encoding: 'utf8', shell: process.platform === 'win32' },
      );
      expect(npm.status, npm.stderr).toBe(0);
      fs.rmSync(source, { recursive: true, force: true });
      const installed = path.join(
        prefix,
        'node_modules',
        'relay-links-fixture',
      );
      expect(fs.lstatSync(installed).isSymbolicLink()).toBe(false);
      expect(fs.existsSync(path.join(installed, 'package.json'))).toBe(true);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 120_000);
});
