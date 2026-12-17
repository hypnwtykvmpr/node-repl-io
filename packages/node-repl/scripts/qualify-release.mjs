/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Qualification ledger enforcer: may this release claim be made?
 *
 * The ledger is one row per (target, case) attempt. The rules are the release
 * clause, not a scoring heuristic:
 *
 * - every target the manifest declares must be present for a release claim;
 *   the others are CI-covered and development-unqualified, so they neither
 *   block nor satisfy it;
 * - a criterion is satisfied only by a PASS observed on physical hardware with
 *   `nativeHardwareFlag: true`; vm-native and container-native never substitute,
 *   and a record with the flag false never counts as native;
 * - packaging criteria (case ids beginning `PLT-`) accept cross-compiled or
 *   container-native records; nothing else does;
 * - a valid FAIL blocks even when a later PASS exists for the same slot;
 * - UNQUALIFIED and BLOCKED stay distinct from each other and from FAIL.
 *
 * Input: `--ledger <file>` (JSON {setId, treeDigest, artifactDigest, rows[]}),
 * `--manifest <file>` (default `qualification/required-lanes.json`),
 * `--tree-digest <sha256:...>`, `--artifact-digest <sha256:...>` (or
 * `--run-descriptor <file>` carrying both), `--json <path>`, `--quiet`.
 *
 * The expected digests never live in the manifest: a tracked file cannot carry
 * the digest of the tree that contains it. They are supplied per qualification
 * run, and a missing or malformed one blocks the claim.
 *
 * Exit codes: 0 a release claim is supported, 3 blocked, 4 malformed/missing
 * input.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const DEFAULT_MANIFEST = path.join(
  PACKAGE_ROOT,
  'qualification',
  'required-lanes.json',
);

const TARGET_IDS = [
  'windows-x64',
  'windows-arm64',
  'macos-x64',
  'macos-arm64',
  'linux-glibc-x64',
  'linux-glibc-arm64',
];
const RESULTS = ['PASS', 'FAIL', 'UNQUALIFIED', 'BLOCKED'];
const COHORTS = ['physical', 'vm-native', 'container-native'];

function parseArguments(argv) {
  const options = {
    ledger: null,
    manifest: DEFAULT_MANIFEST,
    digests: { tree: null, artifact: null },
    runDescriptor: null,
    jsonPath: null,
    quiet: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = argv[index + 1];
    if (argument === '--ledger' && next !== undefined) {
      options.ledger = next;
      index += 1;
    } else if (argument === '--manifest' && next !== undefined) {
      options.manifest = next;
      index += 1;
    } else if (argument === '--tree-digest' && next !== undefined) {
      options.digests.tree = next;
      index += 1;
    } else if (argument === '--artifact-digest' && next !== undefined) {
      options.digests.artifact = next;
      index += 1;
    } else if (argument === '--run-descriptor' && next !== undefined) {
      options.runDescriptor = next;
      index += 1;
    } else if (argument === '--json' && next !== undefined) {
      options.jsonPath = next;
      index += 1;
    } else if (argument === '--quiet') {
      options.quiet = true;
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  if (options.ledger === null) throw new Error('--ledger is required');
  return options;
}

function isPackagingCase(caseId) {
  return typeof caseId === 'string' && caseId.startsWith('PLT-');
}

function readLedger(file) {
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    ledger === null ||
    typeof ledger !== 'object' ||
    !Array.isArray(ledger.rows)
  ) {
    throw new Error('ledger has no rows array');
  }
  for (const [index, row] of ledger.rows.entries()) {
    if (!TARGET_IDS.includes(row?.target)) {
      throw new Error(
        `row ${index} has an unknown target: ${String(row?.target)}`,
      );
    }
    if (!RESULTS.includes(row?.result)) {
      throw new Error(
        `row ${index} has an unknown result: ${String(row?.result)}`,
      );
    }
    if (!COHORTS.includes(row?.cohort)) {
      throw new Error(
        `row ${index} has an unknown cohort: ${String(row?.cohort)}`,
      );
    }
    if (typeof row.caseId !== 'string' || row.caseId.length === 0) {
      throw new Error(`row ${index} has no case id`);
    }
  }
  return ledger;
}

function satisfiesRelease(row) {
  if (row.result !== 'PASS') return false;
  if (row.nativeHardwareFlag !== true) return false;
  if (row.cohort === 'physical') return true;
  return isPackagingCase(row.caseId);
}

function readManifest(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(
      `required-lanes manifest is unreadable at ${file}: ${error instanceof Error ? error.message : 'unreadable'}`,
    );
  }
  const targets = parsed?.release?.targets;
  if (targets === null || typeof targets !== 'object')
    throw new Error(
      `required-lanes manifest has no release.targets map: ${file}`,
    );
  for (const [target, entry] of Object.entries(targets)) {
    if (!TARGET_IDS.includes(target))
      throw new Error(`manifest names an unknown release target: ${target}`);
    if (!Array.isArray(entry?.cases) || entry.cases.length === 0)
      throw new Error(`manifest release target ${target} declares no cases`);
    for (const caseId of entry.cases)
      if (typeof caseId !== 'string' || caseId.length === 0)
        throw new Error(
          `manifest release target ${target} has an empty case id`,
        );
    if (!COHORTS.includes(entry?.cohort ?? parsed.release.cohort))
      throw new Error(
        `manifest release target ${target} has an unknown cohort`,
      );
  }
  const declared = parsed?.release?.requiredDigests ?? ['tree', 'artifact'];
  if (!Array.isArray(declared) || declared.length === 0)
    throw new Error('required-lanes manifest declares no required digests');
  for (const name of declared)
    if (!DIGEST_FIELDS[name])
      throw new Error(`manifest requires an unknown digest: ${String(name)}`);
  return { targets, requiredDigests: declared };
}

const DIGEST_FIELDS = {
  tree: 'treeDigest',
  artifact: 'artifactDigest',
};

/** `sha256:` followed by 64 lowercase hex digits, and not one digit repeated. */
function validDigest(value) {
  if (typeof value !== 'string') return false;
  if (!/^sha256:[0-9a-f]{64}$/.test(value)) return false;
  return !/^sha256:([0-9a-f])\1{63}$/.test(value);
}

/**
 * Expected digests come from the run, never from the manifest: the manifest is
 * tracked in the tree whose digest it would have to contain. A CLI argument
 * wins over a run descriptor field.
 */
function resolveExpectedDigests(options, manifest, reasons) {
  let descriptor = {};
  if (options.runDescriptor !== null) {
    try {
      descriptor = JSON.parse(
        fs.readFileSync(path.resolve(options.runDescriptor), 'utf8'),
      );
    } catch (error) {
      reasons.push({
        code: 'DIGEST_MISMATCH',
        detail: `the run descriptor is unreadable: ${error instanceof Error ? error.message : 'unreadable'}`,
      });
      return {};
    }
  }
  const expected = {};
  for (const name of manifest.requiredDigests) {
    const supplied = options.digests[name] ?? descriptor[DIGEST_FIELDS[name]];
    if (!validDigest(supplied)) {
      reasons.push({
        code: 'DIGEST_MISMATCH',
        detail:
          supplied === undefined || supplied === null
            ? `the run supplied no ${name} digest; pass --${name}-digest <sha256:...>`
            : `the run ${name} digest is not sha256:<64 lowercase hex>: ${String(supplied)}`,
      });
      continue;
    }
    expected[name] = supplied;
  }
  return expected;
}

/** The claim rests on the declared lanes and digests, not on row counts. */
function checkManifest(ledger, manifest, expectedDigests, reasons) {
  const rowsByCase = new Map();
  for (const row of ledger.rows) {
    const key = `${row.target}:${row.caseId}`;
    const bucket = rowsByCase.get(key) ?? [];
    bucket.push(row);
    rowsByCase.set(key, bucket);
  }
  for (const [target, entry] of Object.entries(manifest.targets)) {
    const cohort = entry.cohort ?? 'physical';
    for (const caseId of entry.cases) {
      const rows = rowsByCase.get(`${target}:${caseId}`) ?? [];
      if (rows.length === 0) {
        reasons.push({
          code: 'MISSING_CASE',
          detail: `${target} ${caseId} has no recorded qualification row`,
        });
        continue;
      }
      const satisfying = rows.some(
        (row) =>
          row.result === 'PASS' &&
          row.cohort === cohort &&
          satisfiesRelease(row),
      );
      if (!satisfying) {
        reasons.push({
          code: 'WRONG_COHORT',
          detail: `${target} ${caseId} has no ${cohort} PASS that satisfies the release clause`,
        });
      }
    }
  }
  for (const name of manifest.requiredDigests) {
    const expected = expectedDigests[name];
    if (expected === undefined) continue;
    const field = DIGEST_FIELDS[name];
    const actual = ledger[field];
    if (actual !== expected) {
      reasons.push({
        code: 'DIGEST_MISMATCH',
        detail:
          actual === undefined
            ? `the ledger declares no ${name} digest, and this run requires ${expected}`
            : `the ledger ${field} is ${String(actual)}, not the required ${expected}`,
      });
    }
    // A merged ledger can carry rows from an earlier build; a row that names a
    // digest must name this run's.
    for (const row of ledger.rows) {
      const candidate = row?.[field];
      if (candidate === undefined) continue;
      if (candidate !== expected) {
        reasons.push({
          code: 'DIGEST_MISMATCH',
          detail: `${row.target} ${row.caseId} records ${field} ${String(candidate)}, not the required ${expected}`,
        });
      }
    }
  }
}

function evaluate(ledger, manifest, expectedDigests, digestReasons = []) {
  const reasons = [...digestReasons];
  const presentTargets = new Set(ledger.rows.map((row) => row.target));
  // The manifest decides what a release needs. Targets it does not name are
  // CI-covered and development-unqualified: reported, never blocking.
  const requiredTargets = Object.keys(manifest.targets);
  const developmentTargets = TARGET_IDS.filter(
    (target) => !requiredTargets.includes(target),
  );
  for (const target of requiredTargets) {
    if (!presentTargets.has(target)) {
      reasons.push({
        code: 'MISSING_TARGET',
        detail: `${target} has no recorded qualification row, and the manifest requires it`,
      });
    }
  }

  const byTarget = new Map([
    ...requiredTargets.map((target) => [target, { satisfied: 0, rows: 0 }]),
    ...developmentTargets.map((target) => [target, { satisfied: 0, rows: 0 }]),
  ]);
  const failures = new Map();
  for (const row of ledger.rows) {
    const bucket = byTarget.get(row.target);
    bucket.rows += 1;
    if (satisfiesRelease(row)) bucket.satisfied += 1;
    // A development target contributes to the table only. Its rows are
    // CI-cohort evidence, so nothing they say can block or satisfy a release
    // claim: reporting them as reasons would refuse a ledger that carries the
    // CI lanes alongside the two release lanes.
    if (!requiredTargets.includes(row.target)) continue;
    if (row.result === 'FAIL') {
      const key = `${row.target}:${row.caseId}`;
      failures.set(key, row);
    }
    if (row.result === 'UNQUALIFIED') {
      reasons.push({
        code: 'UNQUALIFIED',
        detail: `${row.target} ${row.caseId} is UNQUALIFIED, which is distinct from BLOCKED`,
      });
    }
    if (row.result === 'BLOCKED') {
      reasons.push({
        code: 'BLOCKED',
        detail: `${row.target} ${row.caseId} is BLOCKED`,
      });
    }
    if (row.result === 'PASS' && !satisfiesRelease(row)) {
      reasons.push({
        code: 'SUBSTITUTE_COHORT',
        detail:
          row.cohort === 'physical'
            ? `${row.target} ${row.caseId} passes without native hardware evidence`
            : `${row.target} ${row.caseId} leans on a ${row.cohort} record that this criterion does not accept`,
      });
    }
  }
  for (const [key, row] of failures) {
    reasons.push({
      code: 'VALID_FAIL',
      detail: `${key} has a valid FAIL (${row.cohort}); a later PASS does not erase it`,
    });
  }

  if (manifest !== undefined)
    checkManifest(ledger, manifest, expectedDigests ?? {}, reasons);

  const table = [...requiredTargets, ...developmentTargets].map((target) => ({
    target,
    rows: byTarget.get(target).rows,
    satisfied: byTarget.get(target).satisfied,
    present: presentTargets.has(target),
    required: requiredTargets.includes(target),
  }));
  const claim = reasons.length === 0 ? 'release' : 'blocked';
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    setId: ledger.setId ?? null,
    requiredTargets,
    developmentTargets,
    claim,
    table,
    reasons,
  };
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  let report;
  try {
    const manifest = readManifest(path.resolve(options.manifest));
    const digestReasons = [];
    const expectedDigests = resolveExpectedDigests(
      options,
      manifest,
      digestReasons,
    );
    report = evaluate(
      readLedger(path.resolve(options.ledger)),
      manifest,
      expectedDigests,
      digestReasons,
    );
  } catch (error) {
    process.stderr.write(
      `qualification ledger: ${error instanceof Error ? error.message : 'unreadable'}\n`,
    );
    return 4;
  }
  if (options.jsonPath !== null) {
    fs.mkdirSync(path.dirname(path.resolve(options.jsonPath)), {
      recursive: true,
    });
    fs.writeFileSync(
      path.resolve(options.jsonPath),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    );
  }
  if (!options.quiet) {
    for (const row of report.table) {
      process.stdout.write(
        `  ${row.target.padEnd(20)} rows=${String(row.rows)} satisfied=${String(row.satisfied)} present=${String(row.present)}\n`,
      );
    }
    for (const reason of report.reasons) {
      process.stdout.write(`  ${reason.code} ${reason.detail}\n`);
    }
    process.stdout.write(`qualification ledger: claim=${report.claim}\n`);
  }
  return report.claim === 'release' ? 0 : 3;
}

process.exitCode = main();
