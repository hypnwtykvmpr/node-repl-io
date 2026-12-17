/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The native payload `@qwen-code/cua-sdk` downloads at install time is
 * checked only against a checksum file served next to it. These digests were
 * taken from the qualified release archives, so a payload replaced at the
 * source or in the local cache no longer verifies.
 *
 * Read-only: nothing here downloads, writes or loads the payload.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CUA_PINNED_SDK_VERSION = '0.29.0';

export interface CuaPayloadPin {
  archive: string;
  archiveSha256: string;
  /** File name in the extracted payload directory to its sha256. */
  files: Readonly<Record<string, string>>;
}

const RUNTIME = 'cua_driver_node_runtime.node';
const UIA_COMPANION = 'qwen-cua-driver-uia.exe';

function pin(value: CuaPayloadPin): CuaPayloadPin {
  return Object.freeze({ ...value, files: Object.freeze({ ...value.files }) });
}

export const CUA_PAYLOAD_PINS: Readonly<Record<string, CuaPayloadPin>> =
  Object.freeze({
    'darwin-universal': pin({
      archive: 'cua-driver-rs-0.29.0-darwin-universal-binary.tar.gz',
      archiveSha256:
        'd330ce7c0c419108361092a41db6309dbaa3a7aff864c2f02a31f2e6b2c69c51',
      files: {
        'libcua_driver_sdk.dylib':
          '036bac569f4de5bbb24f2568a44b88899268e13e521ba1f06134df0d4e8e2bb7',
        [RUNTIME]:
          '50518cee91a26e33793576d163d578a823b807175f9b0e1afa67c8591456c204',
      },
    }),
    'linux-x86_64': pin({
      archive: 'cua-driver-rs-0.29.0-linux-x86_64-binary.tar.gz',
      archiveSha256:
        'e44c151a352121002c3a3db1f1e36af68cfbb6956beaadca1764265e48dce30a',
      files: {
        'libcua_driver_sdk.so':
          'd4e50db45c6334d241f531d28588d77496d5e50bf6ea34c2cc92fb9b437a781a',
        [RUNTIME]:
          'd2230426cd0e45960b63aeaecbbc43dd91f326bdc7d67df1f291185623c33724',
      },
    }),
    'linux-arm64': pin({
      archive: 'cua-driver-rs-0.29.0-linux-arm64-binary.tar.gz',
      archiveSha256:
        'f96e91a197271f994ab20e765405e0d39e859cf72f438fc176045c5fa7f713d0',
      files: {
        'libcua_driver_sdk.so':
          'c628f99e0d7b07200142bc4e38bc18d2d2944dce9303ba161462979bd1f37884',
        [RUNTIME]:
          'b09cc7442c8c6c27dd237946787d27f882c585c75d8f1b2f7e295ae44624f6e8',
      },
    }),
    'windows-x86_64': pin({
      archive: 'cua-driver-rs-0.29.0-windows-x86_64-binary.zip',
      archiveSha256:
        'bfe12cafcab2f730026c0820fcfd7b525a5ac707a857b78d343463150a22dfb4',
      files: {
        'cua_driver_sdk.dll':
          'cef69912b5081217af3aa62fafe29d208e4e9a7d7a68787c78e14c979c1365ff',
        [RUNTIME]:
          '4c08b99a314b0dcfeaa7eb0d001e28b0451ef78b8b64866c609d404cdded70d2',
        [UIA_COMPANION]:
          'aee8b17f7cc7d822134975b2dbdbbb8d083123eb3886686e33de5d3784decc46',
      },
    }),
    'windows-arm64': pin({
      archive: 'cua-driver-rs-0.29.0-windows-arm64-binary.zip',
      archiveSha256:
        '19c01b0b723cd20e9f17150eabfe343a0664134c1530cf9b572309d5a535e34c',
      files: {
        'cua_driver_sdk.dll':
          '951e792f4903cb51536386375b74066622694959f11308041a430b5a123f0a31',
        [RUNTIME]:
          '4822ebd464cabdff3017a5d62bf614cf366dc53ada2e9e7261dbd76bf5da51d0',
        [UIA_COMPANION]:
          'e2871045bd15a2e9de200ba7f9ada0f13d156eda82a63bf8d4a3fc91f13a53fd',
      },
    }),
  });

export interface CuaPayloadTarget {
  cacheKey: string;
  /** Required, with `runtime`; any other pinned file is checked when present. */
  library: string;
  runtime: string;
}

/** The SDK's own target table (`nativeTarget` in its native-assets module). */
export function cuaPayloadTarget(
  platform: string,
  arch: string,
): CuaPayloadTarget | null {
  if (arch !== 'arm64' && arch !== 'x64') return null;
  const releaseArch = arch === 'arm64' ? 'arm64' : 'x86_64';
  switch (platform) {
    case 'darwin':
      return {
        cacheKey: 'darwin-universal',
        library: 'libcua_driver_sdk.dylib',
        runtime: RUNTIME,
      };
    case 'linux':
      return {
        cacheKey: `linux-${releaseArch}`,
        library: 'libcua_driver_sdk.so',
        runtime: RUNTIME,
      };
    case 'win32':
      return {
        cacheKey: `windows-${releaseArch}`,
        library: 'cua_driver_sdk.dll',
        runtime: RUNTIME,
      };
    default:
      return null;
  }
}

export interface LocateCuaPayloadOptions {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  /** The installed SDK's version; its cache directory is named after it. */
  sdkVersion?: string;
  /** Root of the installed SDK package; without it the packaged payload is not considered. */
  sdkPackageRoot?: string;
}

export interface CuaPayloadLocation {
  directory: string;
  source: 'explicit' | 'packaged' | 'cache';
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function hasPayload(directory: string, target: CuaPayloadTarget): boolean {
  return (
    isFile(path.join(directory, target.library)) &&
    isFile(path.join(directory, target.runtime))
  );
}

/** The directory the SDK would load from, in the SDK's own order, or null. */
export function locateCuaPayload(
  options: LocateCuaPayloadOptions = {},
): CuaPayloadLocation | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const target = cuaPayloadTarget(platform, options.arch ?? process.arch);
  if (target === null) return null;
  const explicit = env['QWEN_CUA_SDK_NATIVE_DIR'];
  // The SDK refuses to fall back from an explicit directory, so neither do we.
  if (explicit)
    return { directory: path.resolve(explicit), source: 'explicit' };
  if (options.sdkPackageRoot !== undefined) {
    const packaged = path.join(
      options.sdkPackageRoot,
      '.native',
      target.cacheKey,
    );
    if (hasPayload(packaged, target)) {
      return { directory: packaged, source: 'packaged' };
    }
  }
  const override = env['QWEN_CUA_SDK_CACHE_DIR'];
  const root = override
    ? path.resolve(override)
    : platform === 'win32'
      ? path.join(
          env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local'),
          'Qwen',
          'cua-sdk',
        )
      : path.join(
          env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache'),
          'qwen-code',
          'cua-sdk',
        );
  const cached = path.join(
    root,
    options.sdkVersion ?? CUA_PINNED_SDK_VERSION,
    target.cacheKey,
  );
  return hasPayload(cached, target) &&
    isFile(path.join(cached, 'complete.json'))
    ? { directory: cached, source: 'cache' }
    : null;
}

export type CuaPayloadOutcome =
  | 'verified'
  | 'missing'
  | 'mismatch'
  | 'unreadable'
  | 'unpinned';

/** `absent` is an optional pinned file that is not installed; it does not fail. */
export type CuaPayloadFileState =
  | 'ok'
  | 'missing'
  | 'mismatch'
  | 'unreadable'
  | 'absent';

export interface CuaPayloadFileResult {
  name: string;
  expected: string;
  actual: string | null;
  state: CuaPayloadFileState;
  /** The filesystem error code of an unreadable file. */
  code?: string;
}

export interface CuaPayloadVerification {
  outcome: CuaPayloadOutcome;
  sdkVersion: string;
  cacheKey: string | null;
  directory: string | null;
  files: CuaPayloadFileResult[];
  detail: string;
}

export interface VerifyCuaPayloadOptions {
  directory: string | null;
  sdkVersion: string;
  platform?: string;
  arch?: string;
}

export interface VerifyCuaPayloadDependencies {
  pins?: Readonly<Record<string, CuaPayloadPin>>;
  hashFile?: (file: string) => Promise<string>;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'EUNKNOWN';
}

/** Never throws; any result other than `verified` is a failure. */
export async function verifyCuaPayload(
  options: VerifyCuaPayloadOptions,
  dependencies: VerifyCuaPayloadDependencies = {},
): Promise<CuaPayloadVerification> {
  const pins = dependencies.pins ?? CUA_PAYLOAD_PINS;
  const hashFile = dependencies.hashFile ?? sha256File;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = cuaPayloadTarget(platform, arch);
  const base = {
    sdkVersion: options.sdkVersion,
    cacheKey: target?.cacheKey ?? null,
    directory: options.directory,
  };
  const pinned = target === null ? undefined : pins[target.cacheKey];
  if (
    target === null ||
    pinned === undefined ||
    options.sdkVersion !== CUA_PINNED_SDK_VERSION ||
    pinned.files[target.library] === undefined ||
    pinned.files[target.runtime] === undefined
  ) {
    return {
      ...base,
      outcome: 'unpinned',
      files: [],
      detail: `@qwen-code/cua-sdk ${options.sdkVersion} on ${platform}/${arch} has no pinned digests (pinned: ${CUA_PINNED_SDK_VERSION})`,
    };
  }
  if (options.directory === null) {
    return {
      ...base,
      outcome: 'missing',
      files: [],
      detail: 'no native payload directory is installed',
    };
  }
  const directory = options.directory;
  const required = [target.library, target.runtime];
  const names = [
    ...required,
    ...Object.keys(pinned.files).filter((name) => !required.includes(name)),
  ];
  const files: CuaPayloadFileResult[] = [];
  for (const name of names) {
    const expected = pinned.files[name]!;
    try {
      const actual = await hashFile(path.join(directory, name));
      files.push({
        name,
        expected,
        actual,
        state: actual === expected ? 'ok' : 'mismatch',
      });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        files.push({
          name,
          expected,
          actual: null,
          state: required.includes(name) ? 'missing' : 'absent',
        });
      } else {
        files.push({ name, expected, actual: null, state: 'unreadable', code });
      }
    }
  }
  const outcome: CuaPayloadOutcome = files.some((f) => f.state === 'unreadable')
    ? 'unreadable'
    : files.some((f) => f.state === 'missing')
      ? 'missing'
      : files.some((f) => f.state === 'mismatch')
        ? 'mismatch'
        : 'verified';
  const failures = files
    .filter((f) => f.state !== 'ok' && f.state !== 'absent')
    .map(
      (f) =>
        `${f.name}: ${f.state}${f.code === undefined ? '' : ` (${f.code})`}`,
    );
  return {
    ...base,
    outcome,
    files,
    detail:
      outcome === 'verified'
        ? `every pinned file matches @qwen-code/cua-sdk ${CUA_PINNED_SDK_VERSION} (${target.cacheKey})`
        : failures.join('; '),
  };
}
