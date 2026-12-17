/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Windows state-root ownership: detection, repair and the exact repair
 * command, shared by setup and (through the same functions) by diagnostics.
 *
 * The leftover hazard this covers: a state root created by a build from before
 * the token-owner fix, by an elevated process, is owned by
 * `BUILTIN\Administrators`. The server only trusts a root owned by the
 * interactive user, so it refuses that root for good until ownership is
 * repaired. Current builds never create such a root, even when elevated.
 *
 * Keep `stateRootRepairCommand` in step with `src/io/state-root-protection.ts`
 * (a test pins the two to the same text).
 */

/** The native bootstrap's code for an owner that is not the current user. */
export const FOREIGN_OWNER_CODE = 'NATIVE_FOREIGN_OWNER';

/** Same resolution as `resolveExperimentalStateDirectory` on win32. */
export function resolveWindowsStateRoot(
  env = process.env,
  homeDir = os.homedir(),
) {
  if (env['NODE_REPL_IO_STATE_DIR']) {
    return path.resolve(env['NODE_REPL_IO_STATE_DIR']);
  }
  const base = env['LOCALAPPDATA'] || path.join(homeDir, 'AppData', 'Local');
  return path.join(base, 'node-repl-io');
}

const SID_PATTERN = /^S-1-\d+(?:-\d+)+$/;

/**
 * The SID in `whoami /user /fo csv /nh` output (`"name","S-1-…"`). The name
 * column is ignored: its form varies by host (`MACHINE\user`, a bare `user`
 * on some Microsoft-account profiles), and a composed `DOMAIN\user` can fail
 * to resolve, so ownership is only ever named by SID.
 */
export function parseWhoamiUserSid(output) {
  for (const line of String(output).split(/\r?\n/)) {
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
 * `/user`. Keep this in step with `windowsSystemTool` in
 * `src/io/state-root-protection.ts` (a test pins the two together).
 */
export function windowsSystemTool(name, env = process.env) {
  const root = env['SystemRoot'] ?? env['windir'] ?? 'C:\\Windows';
  return path.win32.join(root, 'System32', name);
}

/**
 * The SID of the account that runs setup, read from its own token through
 * System32's `whoami /user`, or null when that cannot run. `spawn` and `env`
 * are injectable so a test can observe the invocation.
 */
export function currentWindowsUserSid(spawn = spawnSync, env = process.env) {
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
 * The one-line repair, run from an elevated prompt. Recursive, no prompts. The
 * owner is named by SID (`*S-1-…`), which icacls resolves on every host.
 */
export function stateRootRepairCommand(root, sid) {
  return `icacls "${root}" /setowner *${sid ?? '<your SID from whoami /user>'} /T /C /Q`;
}

export function stateRootRepairNextStep(root, sid) {
  return `Run this once from an elevated (Run as administrator) prompt, then retry: ${stateRootRepairCommand(root, sid)}`;
}

/**
 * Read-only: is the state root owned by someone other than the current user?
 * Returns `absent`, `ok`, `foreign-owner`, or `unverified` (any other
 * refusal, which the server's own protection step reports in full).
 */
export function inspectStateRootOwner(root, bootstrap) {
  if (!existsSync(root)) return { state: 'absent' };
  const verify = bootstrap?.verifyPrivatePath;
  if (verify === undefined) {
    return { state: 'unverified', message: 'verifyPrivatePath is unavailable' };
  }
  const result = verify(root);
  if (result.ok) return { state: 'ok' };
  if (result.code === FOREIGN_OWNER_CODE) {
    return { state: 'foreign-owner', message: result.message };
  }
  return { state: 'unverified', code: result.code, message: result.message };
}

/**
 * Applies the repair for an existing root the server would refuse.
 *
 * Elevated: take ownership back for the interactive user over the whole tree
 * (`icacls /setowner`, the same command an unelevated user is told to run),
 * then reset the private ACL through the native `secureDirectory`, which
 * verifies owner and DACL over every child. Unelevated: change nothing and
 * return the exact command.
 *
 * `runSetOwner` is injectable so tests can observe the invocation.
 */
export function ensureStateRoot({
  root,
  bootstrap,
  elevated,
  sid,
  runSetOwner = (command, args) =>
    execFileSync(command, args, { stdio: 'pipe', windowsHide: true }),
}) {
  if (!existsSync(root)) return { state: 'absent', root };
  const secure = bootstrap?.secureDirectory;
  if (secure === undefined) {
    return {
      state: 'failed',
      root,
      message: 'the native bootstrap has no secureDirectory capability',
    };
  }
  const first = secure(root);
  if (first.ok) return { state: 'ok', root };
  if (first.code !== FOREIGN_OWNER_CODE) {
    return { state: 'failed', root, message: first.message, code: first.code };
  }
  const command = stateRootRepairCommand(root, sid);
  const nextStep = stateRootRepairNextStep(root, sid);
  if (!elevated) {
    return {
      state: 'needs-elevated-repair',
      root,
      message: first.message,
      command,
      nextStep,
    };
  }
  if (typeof sid !== 'string') {
    return {
      state: 'failed',
      root,
      message: 'the current user SID could not be read from whoami /user',
      command,
    };
  }
  try {
    runSetOwner(windowsSystemTool('icacls.exe'), [
      root,
      '/setowner',
      `*${sid}`,
      '/T',
      '/C',
      '/Q',
    ]);
  } catch (error) {
    return {
      state: 'failed',
      root,
      message: `taking ownership failed: ${error instanceof Error ? error.message : String(error)}`,
      command,
    };
  }
  const second = secure(root);
  if (!second.ok) {
    return {
      state: 'failed',
      root,
      message: second.message,
      code: second.code,
      command,
    };
  }
  return { state: 'repaired', root };
}
