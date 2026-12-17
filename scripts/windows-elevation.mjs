/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';

import { windowsSystemTool } from './windows-state-root.mjs';

/**
 * Classifies `whoami /groups /fo csv /nh` output on Windows without WMI/CIM.
 *
 * Under UAC split-token elevation on Windows, the token carries High
 * (`S-1-16-12288`) or System (`S-1-16-16384`) mandatory integrity or marks
 * `BUILTIN\Administrators` (`S-1-5-32-544`) with `Group owner`, which causes
 * standard Win32/Node file creation to stamp `Administrators` as the NTFS
 * owner on workspace artifacts instead of the interactive user SID.
 */
export function classifyWindowsWhoamiGroups(csvText) {
  const lines = String(csvText)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let highMandatory = false;
  let adminGroupOwner = false;
  for (const line of lines) {
    if (line.includes('"S-1-16-12288"') || line.includes('"S-1-16-16384"')) {
      highMandatory = true;
    }
    if (
      line.includes('"S-1-5-32-544"') &&
      /Group owner/i.test(line) &&
      !/Use for deny only/i.test(line)
    ) {
      adminGroupOwner = true;
    }
  }
  return {
    elevated: highMandatory || adminGroupOwner,
    highMandatory,
    adminGroupOwner,
  };
}

export function detectWindowsElevation(
  platform = process.platform,
  spawn = spawnSync,
  env = process.env,
) {
  if (platform !== 'win32') {
    return {
      elevated: false,
      highMandatory: false,
      adminGroupOwner: false,
    };
  }
  const probe = spawn(
    windowsSystemTool('whoami.exe', env),
    ['/groups', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  if (probe.status !== 0 || typeof probe.stdout !== 'string') {
    return {
      elevated: false,
      highMandatory: false,
      adminGroupOwner: false,
    };
  }
  return classifyWindowsWhoamiGroups(probe.stdout);
}

/**
 * Informational only, never a refusal: elevated is a normal mode (on a host
 * with UAC disabled it is the only mode), and the managed server owns its state
 * as the interactive user either way. Setup separately repairs a state root an
 * older elevated run left owned by `BUILTIN\Administrators`.
 */
export const ELEVATED_WINDOWS_NOTICE =
  'windows shell is elevated; server state is still owned by your user account';
