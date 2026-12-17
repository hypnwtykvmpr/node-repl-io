/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const nodeDirectory = path.dirname(process.execPath);
const npmCli = [
  path.join(nodeDirectory, 'node_modules/npm/bin/npm-cli.js'),
  path.join(nodeDirectory, '../lib/node_modules/npm/bin/npm-cli.js'),
].find(existsSync);

function run(script, args = []) {
  const child = spawnSync(
    npmCli === undefined ? 'npm' : process.execPath,
    [
      ...(npmCli === undefined ? [] : [npmCli]),
      '--silent',
      'run',
      script,
      '--',
      ...args,
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 50_000,
      windowsHide: true,
    },
  );
  if (child.error) throw child.error;
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

it('runs the npm MCP smoke through the built server', () => {
  const result = run('smoke:mcp');
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain('PASS  lists the two JavaScript tools');
  expect(result.stdout).toContain(
    'PASS  reset gate: plant, reset, absence in order',
  );
  expect(result.stdout).toContain('MCP WIRE SMOKE PASSED');
});

it('runs the npm lifecycle smoke and observes kernel teardown', () => {
  const result = run('smoke:lifecycle');
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain('PASS  server exits on stdin EOF');
  expect(result.stdout).toContain('PASS  kernel child reaped');
  expect(result.stdout).toContain('LIFECYCLE SMOKE PASSED');
});

it('runs the npm lifecycle held-peer control and rejects a live kernel', () => {
  const result = run('smoke:lifecycle', ['--held-peer']);
  expect(result.status, result.stderr + result.stdout).toBe(1);
  expect(result.stdout).toContain('PASS  kernel child holds the witness');
  expect(result.stdout).toContain(
    'PASS  process_tree reports the kernel child',
  );
  expect(result.stdout).toContain('reaped=false');
  expect(result.stdout).toContain('HELD-PEER CONTROL PASSED');
});

it('keeps the npm skip check quiet while preserving its report and exit status', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'npm-check-skips-'));
  try {
    const green =
      '<testsuite tests="1" skipped="0"><testcase name="witness"/></testsuite>';
    const report = path.join(root, 'report.json');
    for (const name of ['unit.xml', 'io.xml', 'probe.xml']) {
      writeFileSync(path.join(root, name), green);
    }
    const args = [
      '--quiet',
      '--root',
      root,
      '--unit',
      'unit.xml',
      '--io',
      'io.xml',
      '--probe',
      'probe.xml',
      '--json',
      report,
    ];
    expect(run('check:skips', args)).toEqual({
      status: 0,
      stdout: '',
      stderr: '',
    });
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({
      ok: true,
    });
    writeFileSync(
      path.join(root, 'io.xml'),
      green.replace('skipped="0"', 'skipped="1"'),
    );
    expect(run('check:skips', args)).toEqual({
      status: 1,
      stdout: '',
      stderr: '',
    });
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({
      ok: false,
      reasons: [{ code: 'SKIPPED', lane: 'io' }],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(['--sdk-tarball', '--browser-tarball'])(
  'refuses the removed %s override before packing or installing',
  (flag) => {
    const result = run('verify:package', [flag, 'unused.tgz']);
    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stderr).toContain(
      'unsupported verify-package option: ' + flag,
    );
    expect(result.stdout).not.toContain('verify output directory:');
  },
);
