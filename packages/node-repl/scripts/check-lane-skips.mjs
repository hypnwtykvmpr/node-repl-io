/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-lane skip gate.
 *
 * A lane that collected nothing, wrote no report or skipped a single test is a
 * failure, including a skipped test inside a carried dependency suite. Vitest
 * reports both a testsuite `skipped` attribute and `<skipped/>` elements, so
 * both are read and the larger count wins: a lane cannot pass by understating
 * one of them.
 *
 *   node scripts/check-lane-skips.mjs [--root DIR] [--unit F] [--io F]
 *                                     [--probe F] [--json PATH] [--quiet]
 *
 * Exit codes: 0 every lane ran and skipped nothing, 1 any lane failed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const LANES = ['unit', 'io', 'probe'];

function parseArguments(argv) {
  const options = {
    root: PACKAGE_ROOT,
    files: {
      unit: 'junit.xml',
      io: 'junit-io.xml',
      probe: 'junit-io-probe.xml',
    },
    jsonPath: null,
    quiet: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = argv[index + 1];
    if (argument === '--root' && next !== undefined) {
      options.root = path.resolve(next);
      index += 1;
    } else if (argument === '--unit' && next !== undefined) {
      options.files.unit = next;
      index += 1;
    } else if (argument === '--io' && next !== undefined) {
      options.files.io = next;
      index += 1;
    } else if (argument === '--probe' && next !== undefined) {
      options.files.probe = next;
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
  return options;
}

function attribute(tag, name) {
  const match = new RegExp(`\\b${name}="([0-9]+)"`).exec(tag);
  return match === null ? null : Number(match[1]);
}

/** Read one lane's junit report. */
export function readLane(file) {
  let body;
  try {
    body = fs.readFileSync(file, 'utf8');
  } catch {
    return { state: 'missing', tests: 0, skipped: 0, path: file };
  }
  let tests = 0;
  let skippedFromAttributes = 0;
  for (const tag of body.match(/<testsuite\s[^>]*>/g) ?? []) {
    tests += attribute(tag, 'tests') ?? 0;
    skippedFromAttributes += attribute(tag, 'skipped') ?? 0;
  }
  const skippedElements = (body.match(/<skipped\b/g) ?? []).length;
  const skipped = Math.max(skippedFromAttributes, skippedElements);
  const state = tests === 0 ? 'empty' : skipped > 0 ? 'skipped' : 'ok';
  return { state, tests, skipped, path: file };
}

export function evaluateLanes(options) {
  const lanes = {};
  const reasons = [];
  for (const lane of LANES) {
    const file = path.resolve(options.root, options.files[lane]);
    const result = readLane(file);
    lanes[lane] = result;
    if (result.state === 'missing') {
      reasons.push({
        code: 'MISSING',
        lane,
        detail: `no junit report at ${result.path}; the lane did not run`,
      });
    } else if (result.state === 'empty') {
      reasons.push({
        code: 'EMPTY',
        lane,
        detail: `${result.path} collected no tests, which is a vacuous pass`,
      });
    } else if (result.state === 'skipped') {
      reasons.push({
        code: 'SKIPPED',
        lane,
        detail: `${result.path} skipped ${result.skipped} test(s); a skip counts as a failure on every lane, including carried dependency suites`,
      });
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ok: reasons.length === 0,
    lanes,
    reasons,
  };
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const report = evaluateLanes(options);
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
    for (const lane of LANES) {
      const entry = report.lanes[lane];
      process.stdout.write(
        `${lane} tests=${entry.tests} skipped=${entry.skipped}\n`,
      );
    }
    for (const reason of report.reasons) {
      process.stdout.write(`${reason.code} ${reason.lane} ${reason.detail}\n`);
    }
    process.stdout.write(
      `lane skips: ${report.ok ? 'clean' : `${report.reasons.length} failure(s)`}\n`,
    );
  }
  return report.ok ? 0 : 1;
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(
      `lane skips: ${error instanceof Error ? error.message : 'unreadable'}\n`,
    );
    process.exitCode = 1;
  }
}
