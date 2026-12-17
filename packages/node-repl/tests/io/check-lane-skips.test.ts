/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(
  here,
  '..',
  '..',
  'scripts',
  'check-lane-skips.mjs',
);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function suite(attributes: string, extra = ''): string {
  return `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="2" failures="0" errors="0" time="0.1">
  <testsuite name="lane" tests="2" failures="0" errors="0" ${attributes} time="0.1">
    <testcase classname="lane" name="one" time="0.01" />
    ${extra}
  </testsuite>
</testsuites>
`;
}

function lane(fixture: { name: string; body?: string }[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'lane-skips-'));
  roots.push(root);
  for (const file of fixture)
    if (file.body !== undefined)
      writeFileSync(path.join(root, file.name), file.body);
  return root;
}

function run(root: string): { status: number; out: string } {
  try {
    const out = execFileSync(
      process.execPath,
      [
        script,
        '--root',
        root,
        '--unit',
        'unit.xml',
        '--io',
        'io.xml',
        '--probe',
        'probe.xml',
        '--json',
        path.join(root, 'report.json'),
      ],
      { encoding: 'utf8' },
    );
    return { status: 0, out };
  } catch (error) {
    const failure = error as {
      status?: number;
      stdout?: string;
      stderr?: string;
    };
    return {
      status: failure.status ?? -1,
      out: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
    };
  }
}

describe('lane skip gate', () => {
  it('passes when every lane ran tests and skipped none', () => {
    const root = lane([
      { name: 'unit.xml', body: suite('skipped="0"') },
      { name: 'io.xml', body: suite('skipped="0"') },
      { name: 'probe.xml', body: suite('skipped="0"') },
    ]);
    const { status, out } = run(root);
    expect(out).toContain('unit tests=2 skipped=0');
    expect(status).toBe(0);
  });

  it('fails when any lane skipped a test', () => {
    const root = lane([
      { name: 'unit.xml', body: suite('skipped="0"') },
      {
        name: 'io.xml',
        body: suite(
          'skipped="1"',
          '<testcase classname="lane" name="two" time="0"><skipped /></testcase>',
        ),
      },
      { name: 'probe.xml', body: suite('skipped="0"') },
    ]);
    const { status, out } = run(root);
    expect(out).toContain('SKIPPED io');
    expect(status).toBe(1);
  });

  it('fails when a lane collected no tests at all', () => {
    const root = lane([
      { name: 'unit.xml', body: suite('skipped="0"') },
      {
        name: 'io.xml',
        body: suite('skipped="0"').replace(
          '<testsuite name="lane" tests="2"',
          '<testsuite name="lane" tests="0"',
        ),
      },
      { name: 'probe.xml', body: suite('skipped="0"') },
    ]);
    const { status, out } = run(root);
    expect(out).toContain('EMPTY io');
    expect(status).toBe(1);
  });

  it('fails when a lane wrote no report', () => {
    const root = lane([
      { name: 'unit.xml', body: suite('skipped="0"') },
      { name: 'io.xml', body: suite('skipped="0"') },
    ]);
    const { status, out } = run(root);
    expect(out).toContain('MISSING probe');
    expect(status).toBe(1);
  });

  it('fails on a skipped element even when the attribute says zero', () => {
    const root = lane([
      {
        name: 'unit.xml',
        body: suite(
          'skipped="0"',
          '<testcase classname="lane" name="third" time="0"><skipped /></testcase>',
        ),
      },
      { name: 'io.xml', body: suite('skipped="0"') },
      { name: 'probe.xml', body: suite('skipped="0"') },
    ]);
    const { status, out } = run(root);
    expect(out).toContain('SKIPPED unit');
    expect(status).toBe(1);
  });
});
