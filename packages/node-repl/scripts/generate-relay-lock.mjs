#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Writes src/desktop-relay/qualified-relay-lock.ts: the npm lockfile that
 * `desktop-relay install` seeds into the relay home, so npm installs exactly
 * the dependency tree that was qualified with pnpm.
 *
 * The tree comes from walking this package's installed dependencies (pnpm
 * installs exactly pnpm-lock.yaml with --frozen-lockfile); the integrity of
 * every package comes from pnpm-lock.yaml. Run it after any dependency change:
 *
 *   node scripts/generate-relay-lock.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(here, '..');
const REPO_ROOT = path.resolve(PACKAGE_DIR, '..', '..');
export const RELAY_LOCK_MODULE = path.join(
  PACKAGE_DIR,
  'src',
  'desktop-relay',
  'qualified-relay-lock.ts',
);
const RELAY_HOME_NAME = 'qwen-desktop-relay-runtime';
const REGISTRY = 'https://registry.npmjs.org';

function unquote(text) {
  if (text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('"') && text.endsWith('"')) return JSON.parse(text);
  return text;
}

/** `name@version` to integrity, from the `packages:` section of a pnpm v9 lock. */
export function parseLockIntegrities(text) {
  const lines = text.split(/\r?\n/);
  const version = lines
    .find((line) => line.startsWith('lockfileVersion:'))
    ?.slice('lockfileVersion:'.length)
    .trim();
  if (version === undefined || unquote(version) !== '9.0') {
    throw new Error(
      `pnpm-lock.yaml lockfileVersion ${version ?? '(none)'} is not 9.0; update this generator`,
    );
  }
  const integrities = new Map();
  let section = '';
  let key;
  for (const line of lines) {
    if (/^\S/.test(line)) {
      section = line;
      key = undefined;
      continue;
    }
    if (section !== 'packages:') continue;
    const entry = /^ {2}(\S.*):$/.exec(line);
    if (entry) {
      key = unquote(entry[1]);
      continue;
    }
    const resolution = /^ {4}resolution: \{integrity: ([^,}\s]+)/.exec(line);
    if (resolution && key !== undefined) integrities.set(key, resolution[1]);
  }
  return integrities;
}

function readManifest(directory) {
  return JSON.parse(
    fs.readFileSync(path.join(directory, 'package.json'), 'utf8'),
  );
}

/**
 * pnpm links every dependency it resolved for a package next to it. Looking
 * further up would reach pnpm's hoisted copies, which include dev packages.
 */
function resolveSibling(modules, dependency) {
  const candidate = path.join(modules, dependency);
  return fs.existsSync(path.join(candidate, 'package.json'))
    ? fs.realpathSync(candidate)
    : undefined;
}

function modulesDirectoryOf(directory, name) {
  let modules = directory;
  for (let depth = name.split('/').length; depth > 0; depth -= 1) {
    modules = path.dirname(modules);
  }
  return modules;
}

/**
 * Walks the installed production dependencies of `packageDir`. Optional and
 * peer dependencies are followed when pnpm installed them.
 */
export function walkInstalledTree(packageDir = PACKAGE_DIR) {
  const nodes = new Map();
  const visit = (directory, name) => {
    const manifest = readManifest(directory);
    if (manifest.name !== name) {
      throw new Error(`${directory} holds ${manifest.name}, expected ${name}`);
    }
    const key = `${name}@${manifest.version}`;
    if (nodes.has(key)) return key;
    const node = {
      name,
      version: manifest.version,
      manifest,
      dependencies: {},
    };
    nodes.set(key, node);
    const modules = modulesDirectoryOf(directory, name);
    for (const [kind, names] of [
      ['dependencies', Object.keys(manifest.dependencies ?? {})],
      [
        'optionalDependencies',
        Object.keys(manifest.optionalDependencies ?? {}),
      ],
      ['peerDependencies', Object.keys(manifest.peerDependencies ?? {})],
    ]) {
      for (const dependency of names) {
        if (dependency in node.dependencies) continue;
        const target = resolveSibling(modules, dependency);
        if (target === undefined) {
          if (kind === 'dependencies') {
            throw new Error(
              `${key} requires ${dependency}, which is not installed`,
            );
          }
          continue;
        }
        node.dependencies[dependency] = visit(target, dependency);
      }
    }
    return key;
  };
  const manifest = readManifest(packageDir);
  const dependencies = {};
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const target = resolveSibling(path.join(packageDir, 'node_modules'), name);
    if (target === undefined) throw new Error(`${name} is not installed`);
    dependencies[name] = visit(target, name);
  }
  return { dependencies, nodes };
}

function tarballUrl(name, version) {
  const base = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
  return `${REGISTRY}/${name}/-/${base}-${version}.tgz`;
}

function entryFor(node, integrity) {
  const { manifest } = node;
  const entry = {
    version: node.version,
    resolved: tarballUrl(node.name, node.version),
    integrity,
  };
  const scripts = manifest.scripts ?? {};
  if (scripts.preinstall || scripts.install || scripts.postinstall) {
    entry.hasInstallScript = true;
  }
  if (typeof manifest.license === 'string') entry.license = manifest.license;
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'peerDependenciesMeta',
  ]) {
    if (manifest[field] && Object.keys(manifest[field]).length > 0) {
      entry[field] = manifest[field];
    }
  }
  if (typeof manifest.bin === 'string') {
    const base = node.name.startsWith('@')
      ? node.name.slice(node.name.indexOf('/') + 1)
      : node.name;
    entry.bin = { [base]: manifest.bin };
  } else if (manifest.bin && Object.keys(manifest.bin).length > 0) {
    entry.bin = manifest.bin;
  }
  for (const field of ['engines', 'os', 'cpu']) {
    if (manifest[field] !== undefined) entry[field] = manifest[field];
  }
  return entry;
}

const childLocation = (parent, name) =>
  parent === '' ? `node_modules/${name}` : `${parent}/node_modules/${name}`;

function ancestors(location) {
  const chain = [location];
  while (location !== '') {
    const index = location.lastIndexOf('/node_modules/');
    location = index < 0 ? '' : location.slice(0, index);
    chain.push(location);
  }
  return chain;
}

/** The npm v3 lock for the relay home: the qualified tree, hoisted as npm would. */
export function buildRelayLock({ graph, integrities }) {
  const placed = new Map();
  const queue = [];
  const place = (parent, name, key) => {
    const { version } = graph.nodes.get(key);
    let target;
    for (const location of ancestors(parent)) {
      const existing = placed.get(childLocation(location, name));
      if (existing !== undefined) {
        if (existing === key) return;
        break;
      }
      target = location;
    }
    if (target === undefined) {
      throw new Error(
        `cannot place ${name}@${version} under ${parent || 'the root'}`,
      );
    }
    const location = childLocation(target, name);
    placed.set(location, key);
    queue.push(location);
  };
  for (const [name, key] of Object.entries(graph.dependencies)) {
    placed.set(childLocation('', name), key);
    queue.push(childLocation('', name));
  }
  while (queue.length > 0) {
    const location = queue.shift();
    const node = graph.nodes.get(placed.get(location));
    for (const [name, key] of Object.entries(node.dependencies)) {
      place(location, name, key);
    }
  }
  // A later placement must not shadow what an earlier package resolved.
  for (const [location, key] of placed) {
    for (const [name, wanted] of Object.entries(
      graph.nodes.get(key).dependencies,
    )) {
      const found = ancestors(location)
        .map((parent) => placed.get(childLocation(parent, name)))
        .find((value) => value !== undefined);
      if (found !== wanted) {
        throw new Error(
          `${location} resolves ${name} to ${found}, expected ${wanted}`,
        );
      }
    }
  }
  const root = {
    name: RELAY_HOME_NAME,
    dependencies: Object.fromEntries(
      Object.entries(graph.dependencies).map(([name, key]) => [
        name,
        graph.nodes.get(key).version,
      ]),
    ),
  };
  const packages = { '': root };
  for (const location of [...placed.keys()].sort()) {
    const key = placed.get(location);
    const integrity = integrities.get(key);
    if (integrity === undefined) {
      throw new Error(`pnpm-lock.yaml has no integrity for ${key}`);
    }
    packages[location] = entryFor(graph.nodes.get(key), integrity);
  }
  return {
    name: RELAY_HOME_NAME,
    lockfileVersion: 3,
    requires: true,
    packages,
  };
}

export function renderRelayLockModule(lock) {
  return `/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Generated by scripts/generate-relay-lock.mjs. Do not edit; regenerate it.

import type { RelayLockfile } from './relay-lock.js';

export const QUALIFIED_RELAY_LOCK: RelayLockfile = ${JSON.stringify(lock, null, 2)};
`;
}

export async function generateRelayLockSource() {
  const integrities = parseLockIntegrities(
    fs.readFileSync(path.join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8'),
  );
  const source = renderRelayLockModule(
    buildRelayLock({ graph: walkInstalledTree(), integrities }),
  );
  const prettier = await import('prettier');
  const options = (await prettier.resolveConfig(RELAY_LOCK_MODULE)) ?? {};
  return prettier.format(source, { ...options, filepath: RELAY_LOCK_MODULE });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  fs.writeFileSync(RELAY_LOCK_MODULE, await generateRelayLockSource());
  process.stdout.write(
    `wrote ${path.relative(REPO_ROOT, RELAY_LOCK_MODULE)}\n`,
  );
}
