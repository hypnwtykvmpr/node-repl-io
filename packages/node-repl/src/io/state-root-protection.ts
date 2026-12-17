/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verified private protection for state and lock roots.
 *
 * POSIX roots are tightened in pure TypeScript: the root itself must be a
 * same-owner 0700 directory and never a link. The tree inside needs no scan —
 * only the owner can create entries inside an owner-only root, so the
 * protection boundary is the root. Windows roots need a real owner/DACL
 * writer policy, which only the native bootstrap can apply and verify; there
 * is no JavaScript fallback because a best-effort ACL edit would silently
 * trust an unverified tree.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { loadOwnershipBootstrap } from './native-ownership.js';
import { securePosixDirectory } from './journal.js';

export class StateRootProtectionError extends Error {
  readonly detail: Readonly<Record<string, unknown>>;
  /** What the operator runs next, when the refusal has a known repair. */
  readonly nextStep: string | undefined;

  constructor(
    message: string,
    detail: Readonly<Record<string, unknown>> = {},
    nextStep?: string,
  ) {
    super(nextStep === undefined ? message : `${message}. ${nextStep}`);
    this.name = 'StateRootProtectionError';
    this.detail = nextStep === undefined ? detail : { ...detail, nextStep };
    this.nextStep = nextStep;
  }
}

/** The native bootstrap's code for an owner that is not the current user. */
export const FOREIGN_OWNER_CODE = 'NATIVE_FOREIGN_OWNER';

/** A Windows security identifier in its string form, e.g. `S-1-5-21-…-1001`. */
const SID_PATTERN = /^S-1-\d+(?:-\d+)+$/;

/**
 * The SID in `whoami /user /fo csv /nh` output (`"name","S-1-…"`). The name
 * column is ignored: its form varies by host (`MACHINE\user`, a bare `user`
 * on some Microsoft-account profiles), and a composed `DOMAIN\user` can fail
 * to resolve, so ownership is only ever named by SID.
 */
export function parseWhoamiUserSid(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const fields = line.trim().match(/"([^"]*)"/g);
    const last = fields?.[fields.length - 1]?.slice(1, -1);
    if (last !== undefined && SID_PATTERN.test(last)) return last;
  }
  return null;
}

/**
 * A Windows system tool by its absolute System32 path. A bare `whoami.exe` is
 * resolved through PATH, and under Git Bash (a harness, or any user's shell)
 * Git's coreutils `whoami` comes first: it prints a bare name and rejects
 * `/user`. `scripts/windows-state-root.mjs` carries the same function for
 * setup (a test pins them together).
 */
export function windowsSystemTool(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const root = env['SystemRoot'] ?? env['windir'] ?? 'C:\\Windows';
  return path.win32.join(root, 'System32', name);
}

/** The slice of spawnSync that reading the token SID needs. */
export type WhoamiSpawn = (
  file: string,
  args: string[],
  options: {
    encoding: 'utf8';
    stdio: ['ignore', 'pipe', 'ignore'];
    windowsHide: true;
  },
) => { status: number | null; stdout: string | null };

/**
 * The SID of the account that runs the server, read from its own token through
 * System32's `whoami /user`, or null when that cannot run.
 */
export function currentWindowsUserSid(
  spawn: WhoamiSpawn = spawnSync,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const probe = spawn(
    windowsSystemTool('whoami.exe', env),
    ['/user', '/fo', 'csv', '/nh'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    },
  );
  return probe.status === 0 && typeof probe.stdout === 'string'
    ? parseWhoamiUserSid(probe.stdout)
    : null;
}
/**
 * The one-line repair for a state root a pre-fix elevated run left owned by
 * `BUILTIN\Administrators`: run from an elevated prompt, recursive, then the
 * next start re-applies the private ACL. The owner is named by SID (`*S-1-…`),
 * which icacls resolves on every host. `scripts/windows-state-root.mjs`
 * carries the same text for setup (a test pins them together).
 */
export function stateRootRepairCommand(
  directory: string,
  sid: string | null = currentWindowsUserSid(),
): string {
  return `icacls "${directory}" /setowner *${sid ?? '<your SID from whoami /user>'} /T /C /Q`;
}

export function stateRootRepairNextStep(
  directory: string,
  sid: string | null = currentWindowsUserSid(),
): string {
  return `Run this once from an elevated (Run as administrator) prompt, then retry: ${stateRootRepairCommand(directory, sid)}`;
}

/**
 * The refusal for a failed native `secureDirectory`, carrying the repair
 * command as `nextStep` when the cause is a foreign owner.
 */
export function stateRootProtectionFailure(
  directory: string,
  result: { readonly message: string; readonly code: string },
): StateRootProtectionError {
  return new StateRootProtectionError(
    `cannot protect the state root: ${result.message}`,
    { directory, code: result.code },
    result.code === FOREIGN_OWNER_CODE
      ? stateRootRepairNextStep(directory)
      : undefined,
  );
}

/**
 * Resolution falls to the declared development root or the installed artifact
 * root, exactly as the ownership loader qualifies it. Protection is a property
 * of the install, never of the backend override a caller selected.
 */
function ownershipResolveRoot(): { readonly root?: string } {
  const declared = process.env['NATIVE_IO_DEVELOPMENT_ROOT'];
  return declared === undefined ? {} : { root: declared };
}

/**
 * Protects one same-owner root in place before any service opens files inside
 * it. Existing children keep their content; Windows children are normalized to
 * inherit the protected root policy. Foreign ownership is refused rather than
 * repaired; a POSIX root that is itself a link is refused, and on Windows
 * links and reparse points inside the tree are refused under the native
 * policy.
 */
export function protectStateRoot(directory: string): void {
  if (process.platform !== 'win32') {
    securePosixDirectory(directory);
    return;
  }
  const loaded = loadOwnershipBootstrap(ownershipResolveRoot());
  if (!loaded.available) {
    throw new StateRootProtectionError(
      `cannot protect the state root: the native bootstrap is unavailable (${loaded.reason})`,
      { directory, reason: loaded.reason, detail: loaded.detail },
    );
  }
  const secure = loaded.bootstrap.secureDirectory;
  if (secure === undefined) {
    throw new StateRootProtectionError(
      'cannot protect the state root: the addon has no secureDirectory capability',
      { directory },
    );
  }
  const result = secure(directory);
  if (!result.ok) {
    throw stateRootProtectionFailure(directory, result);
  }
}
