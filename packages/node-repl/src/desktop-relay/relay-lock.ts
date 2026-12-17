/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The relay installs with npm, which would otherwise pick the newest version
 * each dependency range allows. Seeding the relay home with the qualified
 * lock makes npm install the qualified tree, and the check afterwards refuses
 * any install that drifted from it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { QUALIFIED_RELAY_LOCK } from './qualified-relay-lock.js';

export interface RelayLockPackage {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  link?: boolean;
  inBundle?: boolean;
  hasInstallScript?: boolean;
  license?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  bin?: Record<string, string>;
  engines?: Record<string, string>;
  os?: string[];
  cpu?: string[];
}

export interface RelayLockfile {
  name: string;
  lockfileVersion: 3;
  requires: true;
  packages: Record<string, RelayLockPackage>;
}

export const RELAY_HOME_PACKAGE_NAME = 'qwen-desktop-relay-runtime';
export const RELAY_PACKAGE_LOCATION = 'node_modules/@qwen-code/node-repl-mcp';

export function relayHomeManifest(lock: RelayLockfile = QUALIFIED_RELAY_LOCK): {
  name: string;
  private: true;
  type: 'module';
  dependencies: Record<string, string>;
} {
  return {
    name: RELAY_HOME_PACKAGE_NAME,
    private: true,
    type: 'module',
    dependencies: { ...lock.packages['']?.dependencies },
  };
}

/** Replaces the home's manifest and lock, so a reinstall starts from the qualified tree. */
export function seedRelayHome(
  home: string,
  lock: RelayLockfile = QUALIFIED_RELAY_LOCK,
): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, 'package.json'),
    `${JSON.stringify(relayHomeManifest(lock), null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(home, 'package-lock.json'),
    `${JSON.stringify(lock, null, 2)}\n`,
  );
}

function packageName(location: string): string {
  const marker = 'node_modules/';
  return location.slice(location.lastIndexOf(marker) + marker.length);
}

/** Every way the lock npm wrote differs from the qualified tree; empty means none. */
export function relayInstallProblems(
  installed: unknown,
  qualified: RelayLockfile = QUALIFIED_RELAY_LOCK,
): string[] {
  const lock = installed as { lockfileVersion?: unknown; packages?: unknown };
  if (
    lock === null ||
    typeof lock !== 'object' ||
    lock.lockfileVersion !== 3 ||
    lock.packages === null ||
    typeof lock.packages !== 'object'
  ) {
    return ['package-lock.json is missing or not an npm v3 lock'];
  }
  const packages = lock.packages as Record<string, RelayLockPackage>;
  const allowed = new Map<string, string | undefined>();
  for (const [location, entry] of Object.entries(qualified.packages)) {
    if (location === '') continue;
    allowed.set(`${packageName(location)}@${entry.version}`, entry.integrity);
  }
  const problems: string[] = [];
  for (const [location, entry] of Object.entries(packages)) {
    if (location === '' || location === RELAY_PACKAGE_LOCATION) continue;
    const id = `${packageName(location)}@${entry.version}`;
    if (!allowed.has(id)) {
      problems.push(`${location}: ${id} is not in the qualified lock`);
    } else if (entry.link === true) {
      problems.push(
        `${location}: ${id} is linked, not installed from the registry`,
      );
    } else if (entry.integrity !== allowed.get(id)) {
      problems.push(
        `${location}: ${id} has integrity ${entry.integrity ?? '(none)'}, qualified ${allowed.get(id)}`,
      );
    }
  }
  for (const [name, version] of Object.entries(
    qualified.packages['']?.dependencies ?? {},
  )) {
    const location = `node_modules/${name}`;
    if (packages[location] === undefined) {
      problems.push(`${location} is missing; qualified ${name}@${version}`);
    }
  }
  if (packages[RELAY_PACKAGE_LOCATION] === undefined) {
    problems.push(`${RELAY_PACKAGE_LOCATION} is missing`);
  }
  return problems;
}

export function readRelayInstallProblems(
  home: string,
  qualified: RelayLockfile = QUALIFIED_RELAY_LOCK,
): string[] {
  let installed: unknown;
  try {
    installed = JSON.parse(
      fs.readFileSync(path.join(home, 'package-lock.json'), 'utf8'),
    );
  } catch {
    installed = undefined;
  }
  return relayInstallProblems(installed, qualified);
}
