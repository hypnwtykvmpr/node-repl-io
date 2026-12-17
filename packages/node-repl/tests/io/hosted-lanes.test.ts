/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const WORKFLOW = path.join(
  REPO_ROOT,
  '.github',
  'workflows',
  'native-targets.yml',
);
const MANIFEST = path.join(
  PACKAGE_ROOT,
  'qualification',
  'required-lanes.json',
);

interface HostedManifest {
  targets: string[];
  setup: string[];
  lanes: Record<string, 'all' | string[]>;
}

/**
 * Which lane a workflow command belongs to. The manifest names lanes, the
 * workflow names commands, and this table is the only place the two meet: a
 * command with no entry fails the check instead of leaving coverage silently.
 */
const LANE_OF_COMMAND: Array<{ lane: string; pattern: RegExp }> = [
  { lane: 'build:native', pattern: /^npm run build:native$/ },
  {
    lane: 'verify:package',
    pattern: /^node packages\/node-repl\/scripts\/verify-package\.mjs\b/,
  },
  { lane: 'typecheck', pattern: /^npm run typecheck$/ },
  { lane: 'typecheck:io', pattern: /^npm run typecheck:io$/ },
  { lane: 'unit', pattern: /^npm test$/ },
  { lane: 'cargo', pattern: /^cargo test --locked --workspace$/ },
  {
    lane: 'cargo-fixture',
    pattern: /^cargo test --locked --manifest-path crates\/worker-fixture\//,
  },
  { lane: 'io', pattern: /^npm run test:io -- / },
  { lane: 'io-probe', pattern: /^npm run test:io:probe$/ },
  { lane: 'check:skips', pattern: /^npm run check:skips$/ },
];

interface Step {
  name: string;
  condition: string | null;
  run: string;
}

function jobBlock(workflow: string): string {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ {2}qualify:\s*$/.test(line));
  if (start < 0) throw new Error('the workflow has no qualify job');
  const end = lines.findIndex(
    (line, index) => index > start && /^ {2}\S/.test(line),
  );
  return lines.slice(start + 1, end < 0 ? lines.length : end).join('\n');
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  )
    return trimmed.slice(1, -1);
  return trimmed;
}

function parseSteps(workflow: string): Step[] {
  const lines = jobBlock(workflow).split(/\r?\n/);
  const steps: Step[] = [];
  let current: { head: string[]; body: string[] } | null = null;
  const flush = () => {
    if (current === null) return;
    const text = [...current.head, ...current.body].join('\n');
    const name = /- name:\s*(.+)$/m.exec(text)?.[1];
    const condition = /^\s+if:\s*(.+)$/m.exec(text)?.[1];
    // A block form is `run: |` (or `>`), so match it before the inline form.
    const block = /^\s+run:\s*[|>][-+]?\s*\n([\s\S]*)$/m.exec(text);
    const single =
      block === null ? /^\s+run:\s+(.+)$/m.exec(text)?.[1] : undefined;
    let run = single === undefined ? '' : unquote(single);
    if (block !== null) {
      run = (block[1] ?? '')
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s{10,}/, '').trim())
        .filter((line) => line.length > 0)
        .join('\n');
    }
    if (name !== undefined)
      steps.push({
        name: unquote(name),
        condition: condition === undefined ? null : condition.trim(),
        run,
      });
    current = null;
  };
  for (const line of lines) {
    if (/^ {6}- /.test(line)) {
      flush();
      current = { head: [line], body: [] };
      continue;
    }
    if (current !== null) current.body.push(line);
    else if (line.trim().length > 0) {
      // A job-level key before the first step is not part of any step.
      continue;
    }
  }
  flush();
  return steps;
}

/** Targets a step's `if:` selects, or "fail closed" for anything unparsed. */
function targetsOf(condition: string | null, all: string[]): Set<string> {
  if (condition === null) return new Set(all);
  const equality = condition.split('||').map((part) => part.trim());
  const selected = new Set<string>();
  for (const part of equality) {
    const equals = /^matrix\.target\s*==\s*'([a-z0-9-]+)'$/.exec(part);
    const notEquals = /^matrix\.target\s*!=\s*'([a-z0-9-]+)'$/.exec(part);
    if (equals !== null) {
      selected.add(equals[1] as string);
      continue;
    }
    if (notEquals !== null && equality.length === 1) {
      for (const target of all)
        if (target !== notEquals[1]) selected.add(target);
      continue;
    }
    // Mixed && of inequalities, or any form this test does not model.
    if (/^matrix\.target\s*!=/.test(condition) && condition.includes('&&')) {
      const excluded = [
        ...condition.matchAll(/matrix\.target\s*!=\s*'([a-z0-9-]+)'/g),
      ].map((match) => match[1] as string);
      return new Set(all.filter((target) => !excluded.includes(target)));
    }
    throw new Error(`unmodelled step condition: ${condition}`);
  }
  return selected;
}

function hostedLanes(
  workflow: string,
  manifest: HostedManifest,
): { targets: string[]; actual: Map<string, Set<string>>; problems: string[] } {
  const targets = [...workflow.matchAll(/target:\s*([a-z0-9-]+)/g)].map(
    (match) => match[1] as string,
  );
  const actual = new Map<string, Set<string>>();
  const problems: string[] = [];
  for (const step of parseSteps(workflow)) {
    // Every command of a run block is classified, with shell continuations
    // joined so a lane command split over lines is still one command, and a
    // lane command on a later line cannot slip past a setup-looking first one.
    const lines: string[] = [];
    for (const raw of step.run.split('\n')) {
      const line = raw.trim();
      if (line.length === 0) continue;
      const previous = lines[lines.length - 1];
      if (previous !== undefined && previous.endsWith('\\')) {
        lines[lines.length - 1] =
          `${previous.slice(0, -1).trim()} ${line}`.trim();
        continue;
      }
      lines.push(line);
    }
    if (lines.length === 0) continue;
    const classified = lines.map((line) => ({
      line,
      lane: LANE_OF_COMMAND.find((entry) => entry.pattern.test(line))?.lane,
    }));
    const laneLines = classified.filter((entry) => entry.lane !== undefined);
    if (manifest.setup.includes(step.name)) {
      // A declared setup step may not smuggle a lane past the check.
      for (const entry of laneLines)
        problems.push(
          `setup step "${step.name}" runs a lane command: ${entry.line}`,
        );
      continue;
    }
    if (laneLines.length === 0) {
      problems.push(
        `step "${step.name}" runs an unmapped command: ${lines[0]}`,
      );
      continue;
    }
    const lanes = new Set(laneLines.map((entry) => entry.lane as string));
    if (lanes.size > 1) {
      problems.push(
        `step "${step.name}" runs commands from several lanes: ${[...lanes].sort().join(', ')}`,
      );
      continue;
    }
    const stray = classified.find((entry) => entry.lane === undefined);
    if (stray !== undefined) {
      problems.push(
        `step "${step.name}" runs an unmapped command: ${stray.line}`,
      );
      continue;
    }
    const lane = [...lanes][0] as string;
    const set = actual.get(lane) ?? new Set<string>();
    for (const target of targetsOf(step.condition, targets)) set.add(target);
    actual.set(lane, set);
  }
  return { targets, actual, problems };
}

function readManifest(): HostedManifest {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) as {
    hosted: HostedManifest;
  };
  return manifest.hosted;
}

function compare(workflow: string, manifest: HostedManifest): string[] {
  const { targets, actual, problems } = hostedLanes(workflow, manifest);
  const failures = [...problems];
  if (new Set(targets).size !== new Set(manifest.targets).size)
    failures.push(
      `workflow targets ${[...new Set(targets)].sort().join(',')} differ from the manifest`,
    );
  for (const target of manifest.targets)
    if (!targets.includes(target))
      failures.push(`the workflow does not run hosted target ${target}`);
  for (const [lane, expected] of Object.entries(manifest.lanes)) {
    const want = new Set(expected === 'all' ? manifest.targets : expected);
    const have = actual.get(lane) ?? new Set<string>();
    const missing = [...want].filter((target) => !have.has(target));
    const extra = [...have].filter((target) => !want.has(target));
    if (missing.length > 0)
      failures.push(`${lane} is missing on ${missing.join(',')}`);
    if (extra.length > 0)
      failures.push(`${lane} also runs on ${extra.join(',')}`);
  }
  for (const lane of actual.keys())
    if (!(lane in manifest.lanes))
      failures.push(
        `the workflow runs ${lane}, which the manifest does not declare`,
      );
  return failures;
}

describe('hosted selector coverage', () => {
  it('runs the manifest lane set on exactly the declared targets', () => {
    const workflow = fs.readFileSync(WORKFLOW, 'utf8');
    expect(compare(workflow, readManifest())).toEqual([]);
  });

  it('fails when a lane step is removed from the workflow', () => {
    const workflow = fs.readFileSync(WORKFLOW, 'utf8');
    const withoutPackage = workflow.replace(
      / {6}- name: Verify the installed native package[\s\S]*?(?=\n {6}- |\n {2}\S|\s*$)/,
      '',
    );
    expect(withoutPackage).not.toBe(workflow);
    // Positive control: the text edit really removes the step, so the failure
    // below is the check working, not a mangled fixture.
    expect(compare(workflow, readManifest())).toEqual([]);
    expect(compare(withoutPackage, readManifest()).join('\n')).toContain(
      'verify:package is missing on',
    );
  });

  it('fails when a step condition narrows a lane', () => {
    const workflow = fs.readFileSync(WORKFLOW, 'utf8');
    const narrowed = workflow.replace(
      /( {6}- name: io probe suite\n)/,
      "$1        if: matrix.target == 'linux-x64'\n",
    );
    expect(narrowed).not.toBe(workflow);
    expect(compare(narrowed, readManifest()).join('\n')).toContain(
      'io-probe is missing on',
    );
  });

  it('fails on a command with no lane mapping', () => {
    const workflow = fs.readFileSync(WORKFLOW, 'utf8');
    // The new step is complete in itself and precedes an existing step, so it
    // cannot absorb a neighbour's run line.
    const extra = workflow.replace(
      /( {6}- name: io probe suite\n)/,
      '      - name: Mystery suite\n        run: npm run test:mystery\n$1',
    );
    expect(extra).not.toBe(workflow);
    const failures = compare(extra, readManifest()).join('\n');
    expect(failures).toContain('unmapped command');
    // The neighbouring step still runs its own lane.
    expect(failures).not.toContain('io-probe is missing');
  });
});
