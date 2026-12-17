/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CUA_PAYLOAD_PINS,
  CUA_PINNED_SDK_VERSION,
  cuaPayloadTarget,
  locateCuaPayload,
  verifyCuaPayload,
  type CuaPayloadPin,
} from './cua-payload-pin.js';
import { DESKTOP_RELAY_CUA_SDK_VERSION } from './desktop-relay/constants.js';

const roots: string[] = [];

function scratch(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-pin-'));
  roots.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of roots.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const sha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');

function writePayload(directory: string, files: Record<string, string>) {
  fs.mkdirSync(directory, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(directory, name), text);
  }
}

const HEX64 = /^[0-9a-f]{64}$/;

describe('pinned CUA payload digests', () => {
  it('pins the same SDK version the package and the relay install', () => {
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(manifest.dependencies['@qwen-code/cua-sdk']).toBe(
      CUA_PINNED_SDK_VERSION,
    );
    expect(DESKTOP_RELAY_CUA_SDK_VERSION).toBe(CUA_PINNED_SDK_VERSION);
  });

  it('pins every native target the SDK supports, frozen and well formed', () => {
    expect(Object.keys(CUA_PAYLOAD_PINS).sort()).toEqual([
      'darwin-universal',
      'linux-arm64',
      'linux-x86_64',
      'windows-arm64',
      'windows-x86_64',
    ]);
    expect(Object.isFrozen(CUA_PAYLOAD_PINS)).toBe(true);
    for (const [cacheKey, pin] of Object.entries(CUA_PAYLOAD_PINS)) {
      expect(Object.isFrozen(pin)).toBe(true);
      expect(Object.isFrozen(pin.files)).toBe(true);
      const extension = cacheKey.startsWith('windows-') ? 'zip' : 'tar.gz';
      expect(pin.archive).toBe(
        `cua-driver-rs-${CUA_PINNED_SDK_VERSION}-${cacheKey}-binary.${extension}`,
      );
      expect(pin.archiveSha256).toMatch(HEX64);
      for (const digest of Object.values(pin.files))
        expect(digest).toMatch(HEX64);
    }
    const platforms = [
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'arm64'],
      ['linux', 'x64'],
      ['win32', 'arm64'],
      ['win32', 'x64'],
    ] as const;
    for (const [platform, arch] of platforms) {
      const target = cuaPayloadTarget(platform, arch)!;
      const files = Object.keys(CUA_PAYLOAD_PINS[target.cacheKey]!.files);
      expect(files).toContain(target.library);
      expect(files).toContain(target.runtime);
    }
    expect(Object.keys(CUA_PAYLOAD_PINS['windows-x86_64']!.files)).toContain(
      'qwen-cua-driver-uia.exe',
    );
  });
});

describe('cuaPayloadTarget', () => {
  it('names the SDK cache key, library and runtime for each target', () => {
    expect(cuaPayloadTarget('darwin', 'x64')).toEqual({
      cacheKey: 'darwin-universal',
      library: 'libcua_driver_sdk.dylib',
      runtime: 'cua_driver_node_runtime.node',
    });
    expect(cuaPayloadTarget('linux', 'arm64')).toEqual({
      cacheKey: 'linux-arm64',
      library: 'libcua_driver_sdk.so',
      runtime: 'cua_driver_node_runtime.node',
    });
    expect(cuaPayloadTarget('linux', 'x64')?.cacheKey).toBe('linux-x86_64');
    expect(cuaPayloadTarget('win32', 'x64')).toEqual({
      cacheKey: 'windows-x86_64',
      library: 'cua_driver_sdk.dll',
      runtime: 'cua_driver_node_runtime.node',
    });
    expect(cuaPayloadTarget('win32', 'arm64')?.cacheKey).toBe('windows-arm64');
    expect(cuaPayloadTarget('win32', 'ia32')).toBeNull();
    expect(cuaPayloadTarget('freebsd', 'x64')).toBeNull();
  });
});

describe('locateCuaPayload', () => {
  const runtime = 'cua_driver_node_runtime.node';
  const library = 'libcua_driver_sdk.so';

  it('takes the explicit directory first, as the SDK does, even when it is empty', () => {
    const root = scratch();
    const explicit = path.join(root, 'explicit');
    expect(
      locateCuaPayload({
        env: { QWEN_CUA_SDK_NATIVE_DIR: explicit },
        platform: 'linux',
        arch: 'x64',
        sdkPackageRoot: path.join(root, 'sdk'),
      }),
    ).toEqual({ directory: path.resolve(explicit), source: 'explicit' });
  });

  it('prefers a complete packaged payload over the cache', () => {
    const root = scratch();
    const sdk = path.join(root, 'sdk');
    writePayload(path.join(sdk, '.native', 'linux-x86_64'), {
      [library]: 'l',
      [runtime]: 'r',
    });
    expect(
      locateCuaPayload({
        env: { QWEN_CUA_SDK_CACHE_DIR: path.join(root, 'cache') },
        platform: 'linux',
        arch: 'x64',
        sdkPackageRoot: sdk,
      }),
    ).toEqual({
      directory: path.join(sdk, '.native', 'linux-x86_64'),
      source: 'packaged',
    });
  });

  it('uses the cache only once the SDK marked it complete', () => {
    const root = scratch();
    const sdk = path.join(root, 'sdk');
    writePayload(path.join(sdk, '.native', 'linux-x86_64'), { [library]: 'l' });
    const cached = path.join(
      root,
      'cache',
      CUA_PINNED_SDK_VERSION,
      'linux-x86_64',
    );
    writePayload(cached, { [library]: 'l', [runtime]: 'r' });
    const options = {
      env: { QWEN_CUA_SDK_CACHE_DIR: path.join(root, 'cache') },
      platform: 'linux',
      arch: 'x64',
      sdkPackageRoot: sdk,
    } as const;
    expect(locateCuaPayload(options)).toBeNull();
    fs.writeFileSync(path.join(cached, 'complete.json'), '{}');
    expect(locateCuaPayload(options)).toEqual({
      directory: cached,
      source: 'cache',
    });
  });

  it('finds the default cache root per platform', () => {
    const root = scratch();
    const windows = path.join(
      root,
      'local',
      'Qwen',
      'cua-sdk',
      CUA_PINNED_SDK_VERSION,
      'windows-x86_64',
    );
    writePayload(windows, {
      'cua_driver_sdk.dll': 'l',
      [runtime]: 'r',
      'complete.json': '{}',
    });
    expect(
      locateCuaPayload({
        env: { LOCALAPPDATA: path.join(root, 'local') },
        platform: 'win32',
        arch: 'x64',
      }),
    ).toEqual({ directory: windows, source: 'cache' });

    const xdg = path.join(
      root,
      'xdg',
      'qwen-code',
      'cua-sdk',
      CUA_PINNED_SDK_VERSION,
      'linux-arm64',
    );
    writePayload(xdg, {
      [library]: 'l',
      [runtime]: 'r',
      'complete.json': '{}',
    });
    expect(
      locateCuaPayload({
        env: { XDG_CACHE_HOME: path.join(root, 'xdg') },
        platform: 'linux',
        arch: 'arm64',
      }),
    ).toEqual({ directory: xdg, source: 'cache' });
  });

  it('locates nothing for a target the pin does not cover', () => {
    expect(
      locateCuaPayload({
        env: { QWEN_CUA_SDK_NATIVE_DIR: scratch() },
        platform: 'freebsd',
        arch: 'x64',
      }),
    ).toBeNull();
  });
});

describe('verifyCuaPayload', () => {
  const pins: Readonly<Record<string, CuaPayloadPin>> = {
    'windows-x86_64': {
      archive: 'synthetic.zip',
      archiveSha256: sha256('archive'),
      files: {
        'cua_driver_sdk.dll': sha256('library'),
        'cua_driver_node_runtime.node': sha256('runtime'),
        'qwen-cua-driver-uia.exe': sha256('companion'),
      },
    },
  };
  const good = {
    'cua_driver_sdk.dll': 'library',
    'cua_driver_node_runtime.node': 'runtime',
  };
  const options = (directory: string | null) => ({
    directory,
    sdkVersion: CUA_PINNED_SDK_VERSION,
    platform: 'win32',
    arch: 'x64',
  });

  it('verifies the pinned files and reports an absent optional companion', async () => {
    const directory = scratch();
    writePayload(directory, good);
    const result = await verifyCuaPayload(options(directory), { pins });
    expect(result).toMatchObject({
      outcome: 'verified',
      sdkVersion: CUA_PINNED_SDK_VERSION,
      cacheKey: 'windows-x86_64',
      directory,
    });
    expect(result.files).toEqual([
      {
        name: 'cua_driver_sdk.dll',
        expected: sha256('library'),
        actual: sha256('library'),
        state: 'ok',
      },
      {
        name: 'cua_driver_node_runtime.node',
        expected: sha256('runtime'),
        actual: sha256('runtime'),
        state: 'ok',
      },
      {
        name: 'qwen-cua-driver-uia.exe',
        expected: sha256('companion'),
        actual: null,
        state: 'absent',
      },
    ]);
  });

  it('fails on a changed library or a changed companion that is present', async () => {
    const directory = scratch();
    writePayload(directory, { ...good, 'cua_driver_sdk.dll': 'patched' });
    const changed = await verifyCuaPayload(options(directory), { pins });
    expect(changed.outcome).toBe('mismatch');
    expect(changed.files[0]).toMatchObject({
      state: 'mismatch',
      actual: sha256('patched'),
    });
    expect(changed.detail).toContain('cua_driver_sdk.dll');

    const companion = scratch();
    writePayload(companion, { ...good, 'qwen-cua-driver-uia.exe': 'other' });
    expect((await verifyCuaPayload(options(companion), { pins })).outcome).toBe(
      'mismatch',
    );
  });

  it('reports a missing required file or directory as missing', async () => {
    const directory = scratch();
    writePayload(directory, { 'cua_driver_sdk.dll': 'patched' });
    const result = await verifyCuaPayload(options(directory), { pins });
    expect(result.outcome).toBe('missing');
    expect(result.files[1]).toMatchObject({
      name: 'cua_driver_node_runtime.node',
      state: 'missing',
      actual: null,
    });
    expect((await verifyCuaPayload(options(null), { pins })).outcome).toBe(
      'missing',
    );
  });

  it('reports an unreadable file ahead of missing and mismatched ones', async () => {
    const directory = scratch();
    const result = await verifyCuaPayload(options(directory), {
      pins,
      hashFile: async (file) => {
        if (path.basename(file) === 'cua_driver_node_runtime.node') {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    });
    expect(result.outcome).toBe('unreadable');
    expect(result.files[1]).toMatchObject({
      state: 'unreadable',
      code: 'EACCES',
    });
    expect(result.detail).toContain('EACCES');
  });

  it('never passes an unpinned SDK version or target', async () => {
    const directory = scratch();
    writePayload(directory, good);
    const version = await verifyCuaPayload(
      { ...options(directory), sdkVersion: '0.30.0' },
      { pins },
    );
    expect(version).toMatchObject({ outcome: 'unpinned', files: [] });
    const target = await verifyCuaPayload(
      { ...options(directory), platform: 'linux' },
      { pins },
    );
    expect(target).toMatchObject({
      outcome: 'unpinned',
      cacheKey: 'linux-x86_64',
    });
  });
});
