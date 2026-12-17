#!/usr/bin/env node
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Report what a native artifact tree contains and whether it loads.
 *
 * Usage: node diagnose-io.mjs --dir <tree> [--no-smoke]
 *
 * Prints, as one JSON object:
 *
 *   - the parsed manifest and the resolved addon/worker paths
 *   - every SHA256SUMS entry with its expected and actual digest
 *   - the load-smoke result (addon surface, build identity, worker HELLO)
 *
 * Read-only with respect to installation state: it never swaps, renames or
 * deletes anything.
 */

import { existsSync, readFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SUMS_NAME,
  listFiles,
  parseSums,
  readManifest,
  sha256File,
  verifySums,
} from './io-artifacts.mjs';
import { runSmoke } from './smoke-io.mjs';

const args = process.argv.slice(2);
const index = args.indexOf('--dir');
const directory = index < 0 ? undefined : args[index + 1];
if (directory === undefined) {
  if (args.includes('--help') || args.includes('-h')) {
    console.error('usage: node diagnose-io.mjs --dir <tree> [--no-smoke]');
    console.error(
      '       node diagnose-io.mjs [--json] [--client <name>] [--hub-servers <file>] [--route <url>]   install doctor',
    );
    process.exit(2);
  }
  const { runDoctor } = await import('./doctor-lib.mjs');
  const packageRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
  );
  const value = (flag) => {
    const at = args.indexOf(flag);
    return at < 0 ? undefined : args[at + 1];
  };
  const doctor = await runDoctor({
    packageRoot,
    json: args.includes('--json'),
    client: value('--client'),
    // Both inputs are opt-in: the doctor never guesses a hub location and
    // never probes a route the operator did not name.
    hubServers: value('--hub-servers'),
    routeUrl: value('--route'),
  });
  process.exit(doctor.ok ? 0 : 1);
}
const skipSmoke = args.includes('--no-smoke');
const root = path.resolve(directory);

const report = {
  ok: false,
  dir: root,
  manifest: null,
  addon: null,
  worker: null,
  checksums: null,
  smoke: null,
  reason: null,
};

function finish(code) {
  writeSync(1, JSON.stringify(report, null, 2) + '\n');
  process.exit(code);
}

let resolved;
try {
  resolved = readManifest(root);
} catch (error) {
  report.reason = `manifest-unreadable: ${error instanceof Error ? error.message : String(error)}`;
  finish(1);
}
report.manifest = resolved.manifest;
const targetDirectory = path.dirname(resolved.manifestPath);
report.addon = path.join(targetDirectory, resolved.manifest.addon.file ?? '');
report.worker = path.join(targetDirectory, resolved.manifest.worker.file ?? '');

const sumsPath = path.join(root, SUMS_NAME);
if (existsSync(sumsPath)) {
  const text = readFileSync(sumsPath, 'utf8');
  const entries = [...parseSums(text).entries()].map(([relative, expected]) => {
    const absolute = path.join(root, relative);
    return {
      file: relative,
      expected,
      actual: existsSync(absolute) ? sha256File(absolute) : null,
    };
  });
  report.checksums = { ...verifySums(root, text), entries };
} else {
  report.checksums = {
    ok: false,
    reason: `no ${SUMS_NAME}`,
    entries: listFiles(root).map((file) => ({
      file: file.relative,
      expected: null,
      actual: sha256File(file.absolute),
    })),
  };
}

if (!skipSmoke) {
  try {
    report.smoke = await runSmoke(root);
  } catch (error) {
    report.smoke = {
      ok: false,
      reason: `smoke-threw: ${error instanceof Error ? error.message : String(error)}`,
      checks: [],
    };
  }
}

report.ok =
  report.checksums.ok === true && (skipSmoke || report.smoke?.ok === true);
if (!report.ok) {
  report.reason =
    report.checksums.ok !== true
      ? 'checksums-do-not-match'
      : report.smoke?.ok === true || skipSmoke
        ? null
        : `smoke-failed: ${report.smoke?.reason}`;
}
finish(report.ok ? 0 : 1);
