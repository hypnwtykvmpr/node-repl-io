/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { DurableAdmissionService } from './io/admission.js';
import type { AdmissionRecord } from './io/admission-types.js';
import { JOURNAL_FILE_NAME, JournalStore } from './io/journal.js';
import { loadOwnershipBootstrap } from './io/native-ownership.js';
import { createProcessTreeService } from './io/process-tree.js';
import { probeExperimentalStateFilesystem } from './experimental.js';
import { main } from './recover-slots.js';

const hostId = 'a'.repeat(32);
const brokerInstance = 'b'.repeat(32);
const capacityKey = 'sessions.admitted';
const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const workspaceRoot = realpathSync.native(join(packageRoot, '../..'));
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function row(
  i: number,
  overrides: Partial<AdmissionRecord> = {},
): AdmissionRecord {
  const now = Date.now();
  return {
    requestId: 'r1.' + now + '.' + i.toString(16).padStart(32, '0'),
    requestIdTimestamp: now,
    kind: 'session',
    canonicalHash: 'sha256:' + 'a'.repeat(64),
    owner: null,
    workerIncarnation: null,
    configVersion: null,
    lookup: {
      lookupKind: 'session',
      session: {
        hostId,
        brokerInstance,
        sessionId: 's-' + randomUUID(),
        generation: 1,
        state: 'closed',
      } as Extract<
        AdmissionRecord['lookup'],
        { lookupKind: 'session' }
      >['session'],
    },
    reservations: { [capacityKey]: 1 },
    phase: 'lost',
    version: 1,
    admittedAt: now,
    lifecycleResolvedAt: null,
    reservationsReleased: false,
    lostReason: 'broker-restart',
    ...overrides,
  };
}

async function fixture(
  records: AdmissionRecord[],
  parent = realpathSync.native(tmpdir()),
) {
  const root = mkdtempSync(join(parent, 'recover-slots-'));
  directories.push(root);
  const requestedState = join(root, 'state');
  await probeExperimentalStateFilesystem(requestedState, true);
  const state = realpathSync.native(requestedState);
  const broker = await DurableAdmissionService.open({
    directory: state,
    capacity: {},
  });
  await broker.close();
  writeFileSync(join(state, 'installation-id'), hostId);
  const store = await JournalStore.open({ directory: state });
  try {
    for (const record of records) await store.appendPut(record, Date.now());
  } finally {
    await store.close();
  }
  const journal = join(state, JOURNAL_FILE_NAME);
  const backup = join(root, 'exact-copy.log');
  copyFileSync(journal, backup);
  return { journal, state, backup, root, original: readFileSync(journal) };
}

async function listener(host: '127.0.0.1' | '::1' = '127.0.0.1') {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Missing TCP port');
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function unusedPort() {
  const open = await listener();
  await open.close();
  return open.port;
}

async function spawnRecovery(args: string[], throughWorkspace = false) {
  const npmCli = [
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
  ].find(existsSync);
  const usePathNpm = throughWorkspace && npmCli === undefined;
  const executable = usePathNpm ? 'npm' : process.execPath;
  const invocation = throughWorkspace
    ? [...(npmCli === undefined ? [] : [npmCli]), 'run', 'recover-slots', '--']
    : [join(packageRoot, 'dist', 'recover-slots.js')];
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(executable, [...invocation, ...args], {
        cwd: throughWorkspace ? workspaceRoot : packageRoot,
        windowsHide: true,
        env: { ...process.env, npm_config_update_notifier: 'false' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
      });
      child.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    },
  );
}

function command(
  file: Awaited<ReturnType<typeof fixture>>,
  port: number,
  args: string[] = [],
  throughWorkspace = false,
) {
  return spawnRecovery(
    [
      '--backup',
      throughWorkspace ? relative(workspaceRoot, file.backup) : file.backup,
      '--hub-port',
      String(port),
      '--state-dir',
      throughWorkspace ? relative(workspaceRoot, file.state) : file.state,
      ...args,
    ],
    throughWorkspace,
  );
}

function sessionOf(record: AdmissionRecord) {
  if (record.lookup.lookupKind !== 'session')
    throw new Error('Expected a session');
  return record.lookup.session;
}

function unchanged(file: Awaited<ReturnType<typeof fixture>>) {
  expect(readFileSync(file.journal)).toEqual(file.original);
  expect(readFileSync(file.backup)).toEqual(file.original);
}

it('prints recovery usage and refuses missing required flags with the same next step', async () => {
  const usage =
    'npm run recover-slots -- --backup <copy> --hub-port <port> [--state-dir <dir>] [--session <session-id> ...] [--apply]';
  const help = await spawnRecovery(['--help']);
  expect(help.code, help.stderr).toBe(0);
  expect(help.stdout.trim()).toBe(usage);
  expect(help.stderr).toBe('');

  const root = mkdtempSync(
    join(realpathSync.native(tmpdir()), 'recover-argv-'),
  );
  directories.push(root);
  const state = join(root, 'state');
  for (const supplied of [
    ['--backup', join(root, 'copy.log')],
    ['--hub-port', String(await unusedPort())],
  ]) {
    const refused = await spawnRecovery(['--state-dir', state, ...supplied]);
    expect(refused.code, refused.stderr).toBe(1);
    expect(refused.stdout).toBe('');
    expect(refused.stderr.trim().split(/\r?\n/)).toEqual([
      'Supply an exact --backup, the hub --hub-port, and any distinct --session IDs.',
      'Next step: ' + usage,
    ]);
  }
  expect(existsSync(state)).toBe(false);
});

it('previews workspace-relative paths and applies just the selected row', async () => {
  const eligible = row(1, { sessionKernels: [] });
  const other = row(2, { lostReason: 'unknown' });
  const stillStarted = row(3, { phase: 'started', lostReason: undefined });
  const file = await fixture([eligible, other, stillStarted], workspaceRoot);
  const id = sessionOf(eligible).sessionId;
  const port = await unusedPort();
  const preview = await command(file, port, [], true);
  expect(preview.code, preview.stderr).toBe(0);
  expect(
    JSON.parse(preview.stdout.slice(preview.stdout.indexOf('{'))),
  ).toMatchObject({
    mode: 'dry-run',
    capacityBefore: 3,
    capacityAfter: 2,
    matched: [{ sessionId: id, kernelInventory: 'no kernels recorded' }],
    released: [],
  });
  unchanged(file);

  const result = await command(file, port, ['--session', id, '--apply']);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    mode: 'apply',
    capacityBefore: 3,
    capacityAfter: 2,
    matched: [{ sessionId: id }],
    released: [{ sessionId: id }],
  });
  const store = await JournalStore.open({ directory: file.state });
  try {
    expect(store.loaded.records).toEqual([
      expect.objectContaining({
        requestId: eligible.requestId,
        phase: 'lost',
        reservationsReleased: true,
      }),
      other,
      stillStarted,
    ]);
    expect(
      readFileSync(file.journal).subarray(0, file.original.length),
    ).toEqual(file.original);
    expect(readFileSync(file.backup)).toEqual(file.original);
  } finally {
    await store.close();
  }
}, 20_000);

it.each(['127.0.0.1', '::1'] as const)(
  'refuses an apply while the hub port listens on %s',
  async (host) => {
    const eligible = row(1);
    const file = await fixture([eligible]);
    const open = await listener(host);
    try {
      const reply = await command(file, open.port, [
        '--session',
        sessionOf(eligible).sessionId,
        '--apply',
      ]);
      expect(reply.code, reply.stderr).toBe(1);
      expect(reply.stderr).toContain(' on ' + host + ' ');
      expect(reply.stderr).toMatch(/a listener answered.*Next step/is);
      unchanged(file);
    } finally {
      await open.close();
    }
  },
);

it('refuses a nonmatching digest before making any changes', async () => {
  const file = await fixture([row(1)]);
  writeFileSync(file.backup, 'not an exact copy');
  const reply = await command(file, await unusedPort());
  expect(reply).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/differs.*Next step/is),
  });
  expect(readFileSync(file.journal)).toEqual(file.original);
  expect(readFileSync(file.backup, 'utf8')).toBe('not an exact copy');
});

it('refuses a state root redirected through a link', async () => {
  const file = await fixture([row(1)]);
  const linked = join(file.root, 'redirect');
  symlinkSync(
    file.state,
    linked,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const reply = await command({ ...file, state: linked }, await unusedPort());
  expect(reply).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/state root.*Next step/is),
  });
  unchanged(file);
});

it('refuses an unprotected or foreign state root without repairing it', async () => {
  const file = await fixture([row(1)]);
  const unprotected = join(file.root, 'unprotected');
  mkdirSync(unprotected, { mode: 0o755 });
  if (process.platform !== 'win32') chmodSync(unprotected, 0o755);
  copyFileSync(file.journal, join(unprotected, JOURNAL_FILE_NAME));
  copyFileSync(
    join(file.state, 'installation-id'),
    join(unprotected, 'installation-id'),
  );
  const reply = await command(
    { ...file, state: unprotected },
    await unusedPort(),
  );
  expect(reply).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/state root.*owned private.*Next step/is),
  });
  unchanged(file);
  expect(readFileSync(join(unprotected, JOURNAL_FILE_NAME))).toEqual(
    file.original,
  );
});

it('refuses a selected session with unresolved child work before releasing any selected row', async () => {
  const clear = row(1);
  const blocked = row(2);
  const { hostId, brokerInstance, generation, sessionId } = sessionOf(blocked);
  const child = row(3, {
    owner: { hostId, brokerInstance, generation, sessionId },
    kind: 'operation',
    lookup: { lookupKind: 'operation', operation: {} as never },
    reservations: { 'operations.admitted': 1 },
  });
  const file = await fixture([clear, blocked, child]);
  const reply = await command(file, await unusedPort(), [
    '--session',
    sessionOf(clear).sessionId,
    '--session',
    sessionId,
    '--apply',
  ]);
  expect(reply).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/unresolved child.*Next step/is),
  });
  unchanged(file);
});

it('refuses a selected reservation with a recorded kernel that is still alive', async () => {
  const loaded = loadOwnershipBootstrap({
    root: process.env['NATIVE_IO_DEVELOPMENT_ROOT'],
  });
  if (!loaded.available)
    throw new Error('The process snapshot addon did not load');
  const snapshot = createProcessTreeService(
    loaded.bootstrap.processTreeSnapshot,
  ).snapshot({ rootPid: process.pid });
  if (!snapshot.ok) throw new Error('Could not read the test process identity');
  const identity = snapshot.result.nodes.find(
    (node) => node.pid === process.pid,
  );
  if (identity === undefined)
    throw new Error('The snapshot missed the test process');
  const eligible = row(1, {
    sessionKernels: [{ pid: identity.pid, createdAt: identity.createdAt }],
  });
  const file = await fixture([eligible]);
  const reply = await command(file, await unusedPort(), [
    '--session',
    sessionOf(eligible).sessionId,
    '--apply',
  ]);
  expect(reply).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/kernel.*Next step/is),
  });
  unchanged(file);
});

it('refuses apply without an explicit selected session and refuses a nonmatching selection', async () => {
  const other = row(1, { lostReason: 'unknown' });
  const file = await fixture([other]);
  const port = await unusedPort();
  const noSelection = await command(file, port, ['--apply']);
  expect(noSelection).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/--session.*Next step/is),
  });
  const notEligible = await command(file, port, [
    '--session',
    sessionOf(other).sessionId,
    '--apply',
  ]);
  expect(notEligible).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/not eligible.*Next step/is),
  });
  unchanged(file);
}, 15_000);

it('refuses a live installation owner even when the hub port is free', async () => {
  const file = await fixture([row(1)]);
  const port = await unusedPort();
  const owner = await JournalStore.open({ directory: file.state });
  try {
    const reply = await command(file, port);
    expect(reply).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/journal.*(live|own)|owns.*journal/is),
    });
    unchanged(file);
  } finally {
    await owner.close();
  }
});

it('refuses to repair a torn tail even when the backup has the same bytes', async () => {
  const file = await fixture([row(1)]);
  appendFileSync(file.journal, Buffer.from([0x01, 0x02]));
  copyFileSync(file.journal, file.backup);
  const torn = readFileSync(file.journal);
  const reply = await command(file, await unusedPort(), [
    '--session',
    sessionOf(row(2)).sessionId,
    '--apply',
  ]);
  expect(reply).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/torn tail.*Next step/is),
  });
  expect(readFileSync(file.journal)).toEqual(torn);
  expect(readFileSync(file.backup)).toEqual(torn);
});

it.each(['uncertain-fixture.json', JOURNAL_FILE_NAME + '.tmp-fixture'])(
  'refuses to apply while %s is present',
  async (name) => {
    const eligible = row(1);
    const file = await fixture([eligible]);
    const pending = join(file.state, name);
    const contents = Buffer.from('pending recovery fixture');
    writeFileSync(pending, contents, { mode: 0o600 });
    const entries = readdirSync(file.state).sort();
    const reply = await command(file, await unusedPort(), [
      '--session',
      sessionOf(eligible).sessionId,
      '--apply',
    ]);
    expect(reply).toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringMatching(/pending recovery files.*Next step/is),
    });
    unchanged(file);
    expect(readFileSync(pending)).toEqual(contents);
    expect(readdirSync(file.state).sort()).toEqual(entries);
  },
);

it('reports durable releases if a later transition is rejected', async () => {
  const first = row(1);
  const second = row(2);
  const file = await fixture([first, second]);
  const port = await unusedPort();
  const firstId = sessionOf(first).sessionId;
  const secondId = sessionOf(second).sessionId;
  const transition = DurableAdmissionService.prototype.transition;
  const apply = vi
    .spyOn(DurableAdmissionService.prototype, 'transition')
    .mockImplementation(function (
      this: DurableAdmissionService,
      expected,
      event,
    ) {
      if (expected.requestId === second.requestId) {
        return Promise.resolve({
          kind: 'rejected',
          error: {
            code: 'INTERNAL',
            phase: 'running',
            message: 'Fixture refusal',
            retryable: false,
          },
        });
      }
      return transition.call(this, expected, event);
    });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exitCode = process.exitCode;
  try {
    await main([
      '--backup',
      file.backup,
      '--hub-port',
      String(port),
      '--state-dir',
      file.state,
      '--session',
      firstId,
      '--session',
      secondId,
      '--apply',
    ]);
    expect(process.exitCode).toBe(1);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      mode: 'apply',
      capacityBefore: 2,
      capacityAfter: 1,
      matched: [{ sessionId: firstId }, { sessionId: secondId }],
      released: [{ sessionId: firstId }],
    });
    expect(error).toHaveBeenNthCalledWith(1, expect.stringContaining(secondId));
    expect(error).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('fresh backup'),
    );
  } finally {
    process.exitCode = exitCode;
    error.mockRestore();
    log.mockRestore();
    apply.mockRestore();
  }

  const store = await JournalStore.open({ directory: file.state });
  try {
    expect(store.loaded.records).toEqual([
      expect.objectContaining({
        requestId: first.requestId,
        version: first.version + 1,
        reservationsReleased: true,
      }),
      second,
    ]);
    expect(readFileSync(file.backup)).toEqual(file.original);
  } finally {
    await store.close();
  }
});
