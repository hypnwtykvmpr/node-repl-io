// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, it } from 'vitest';
import { createDefaultLimits } from '../../src/io/limits.js';
import { envelopeFromReply } from '../../src/io/mcp-response.js';
import type {
  CapabilitiesResult,
  JsResult,
  ProcessTreeResult,
  SessionDescriptor,
  SessionPage,
  ToolResult,
} from '../../src/io/types.js';
import { CLIENT_KEY_META } from '../../src/sessions/defaults.js';
import { startForwardingHub } from './fixtures/hub/hub.js';
import { NATIVE_ROOT } from './fixtures/cap/harness.js';

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  let failure: unknown;
  for (const release of cleanup.splice(0).reverse()) {
    try {
      await release();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
});

function ok<T>(envelope: ToolResult<T>): T {
  if (!envelope.ok) throw new Error(JSON.stringify(envelope.error));
  return envelope.result;
}

function occupancy(capabilities: CapabilitiesResult) {
  expect(capabilities.sessionCapacity).toBeDefined();
  return capabilities.sessionCapacity!;
}

function assertCell(result: ToolResult<JsResult>, value: string) {
  const cell = ok(result);
  expect(cell.terminal).toBe('succeeded');
  const text = cell.text.trim();
  expect(text.slice(0, value.length)).toBe(value);
  const suffix = text.slice(value.length).trimStart();
  if (suffix !== '')
    expect(suffix).toMatch(/^Computer Use JavaScript runtime\b/);
  return cell;
}

type SdkCall = <T>(
  name: string,
  args?: Record<string, unknown>,
  key?: string,
) => Promise<ToolResult<T>>;

function sdkCall(client: Client): SdkCall {
  return async <T>(
    name: string,
    args: Record<string, unknown> = {},
    key?: string,
  ) => {
    const reply = await client.callTool(
      {
        name,
        arguments: args,
        ...(key === undefined ? {} : { _meta: { [CLIENT_KEY_META]: key } }),
      },
      undefined,
      { timeout: 30_000 },
    );
    const envelope = envelopeFromReply(reply) as ToolResult<T> | null;
    if (envelope === null) throw new Error(`No envelope from ${name}`);
    return envelope;
  };
}

/** Existence proof only. Signal zero never terminates a process. */
function absent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw error;
  }
}

function fixtureDirectory(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'io-shared-capacity-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function launchBroker(root: string) {
  const client = new Client({ name: 'capacity-hub', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('dist/experimental.js')],
    cwd: root,
    env: {
      NODE_REPL_IO_STATE_DIR: path.join(root, 'state'),
      NATIVE_IO_DEVELOPMENT_ROOT: NATIVE_ROOT,
      NODE_REPL_IO_REQUIRE_CLIENT_KEY: '1',
      NODE_REPL_IO_CONTROL: 'off',
    },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (bytes: Buffer) => {
    stderr = (stderr + bytes.toString()).slice(-4096);
  });
  cleanup.push(() => client.close());
  try {
    await client.connect(transport, { timeout: 20_000 });
  } catch (error) {
    throw new Error(`Cannot open the isolated broker. ${stderr}`, {
      cause: error,
    });
  }
  const pid = transport.pid;
  if (pid === null)
    throw new Error('The broker did not provide its child PID.');
  return { client, call: sdkCall(client), pid };
}

it('admits twelve concurrent code-only fronts at the default shared-broker limit', async () => {
  const labels = Array.from({ length: 12 }, (_, index) => `front-${index}`);
  const hub = await startForwardingHub({ labels, stampClients: true });
  cleanup.push(() => hub.dispose());
  const capabilities = ok(
    await sdkCall(hub.upstream)<CapabilitiesResult>('io_capabilities'),
  );
  expect(capabilities.sessionPolicy?.maxSessions.source).toBe('default');
  expect(capabilities.limits.sessions.maxAdmitted).toBeGreaterThanOrEqual(
    labels.length,
  );

  const firstCells = await Promise.all(
    hub.downstream.map((front) =>
      front.call<JsResult>('js', {
        code: `var marker = ${JSON.stringify(front.label)}; nodeRepl.write(marker);`,
      }),
    ),
  );
  const sessions = firstCells.map(
    (result, index) => assertCell(result, labels[index]!).sessionId,
  );
  expect(new Set(sessions).size).toBe(12);
  const secondCells = await Promise.all(
    hub.downstream.map((front) =>
      front.call<JsResult>('js', {
        code: 'nodeRepl.write(marker);',
      }),
    ),
  );
  secondCells.forEach((result, index) => {
    expect(assertCell(result, labels[index]!).sessionId).toBe(sessions[index]);
  });
  expect(
    occupancy(
      ok(await sdkCall(hub.upstream)<CapabilitiesResult>('io_capabilities')),
    ).used,
  ).toBe(12);
});

it('proves cleanup on broker-visible transport close and on a quiet shared front’s idle expiry', async () => {
  const direct = await startForwardingHub({ labels: ['direct'] });
  cleanup.push(() => direct.dispose());
  const wire = sdkCall(direct.upstream);
  assertCell(
    await wire<JsResult>('js', { code: 'nodeRepl.write("direct");' }),
    'direct',
  );
  expect(
    occupancy(ok(await wire<CapabilitiesResult>('io_capabilities'))).used,
  ).toBe(1);
  await direct.upstream.close();
  await expect
    .poll(
      () =>
        direct.runtime.admission.diagnostics().reservations[
          'sessions.admitted'
        ] ?? 0,
      { timeout: 10_000 },
    )
    .toBe(0);

  // A shared hub does not forward an individual front close. The broker's
  // idle expiry is the recovery path while that upstream transport stays open.
  const idleMs = 1_000;
  const shared = await startForwardingHub({
    labels: ['silent', 'observer'],
    idleExpiryMs: idleMs,
    stampClients: true,
  });
  cleanup.push(() => shared.dispose());
  const silent = shared.byLabel('silent');
  const observer = shared.byLabel('observer');
  const departed = assertCell(
    await silent.call<JsResult>('js', { code: 'nodeRepl.write("silent");' }),
    'silent',
  );
  const before = ok(
    await silent.call<SessionPage>('session_list'),
  ).sessions.find((session) => session.sessionId === departed.sessionId);
  expect(before?.state).toBe('open');
  expect(
    Date.parse(before!.expiresAt!) - Date.parse(before!.lastActivityAt),
  ).toBe(idleMs);
  await silent.disconnect();
  await expect
    .poll(
      async () =>
        occupancy(
          ok(await observer.call<CapabilitiesResult>('io_capabilities')),
        ).used,
      { timeout: 12_000 },
    )
    .toBe(0);
  assertCell(
    await observer.call<JsResult>('js', {
      code: 'nodeRepl.write("replacement");',
    }),
    'replacement',
  );
});

it('recovers an abruptly stopped broker’s dispatched slots after every old kernel is gone', async () => {
  const root = fixtureDirectory();
  const first = await launchBroker(root);
  const firstCaps = ok(await first.call<CapabilitiesResult>('io_capabilities'));
  const fronts = Array.from(
    { length: 3 },
    (_, index) => `restart-front-${index}`,
  );
  const cells = await Promise.all(
    fronts.map((front) =>
      first.call<JsResult>(
        'js',
        {
          code: `console.log(${JSON.stringify(front)});`,
        },
        front,
      ),
    ),
  );
  const oldSessions = cells.map(
    (result, index) => assertCell(result, fronts[index]!).sessionId,
  );
  expect(new Set(oldSessions).size).toBe(fronts.length);
  expect(
    occupancy(ok(await first.call<CapabilitiesResult>('io_capabilities'))).used,
  ).toBe(fronts.length);

  const processes = ok(
    await first.call<ProcessTreeResult>('process_tree', { rootPid: first.pid }),
  );
  const oldKernels = processes.nodes.filter(
    (node) =>
      node.parentPid === first.pid && /^node(?:\.exe)?$/i.test(node.imageName),
  );
  expect(oldKernels).toHaveLength(fronts.length);
  const journal = await open(path.join(root, 'state', 'journal.log'));
  try {
    const bytes = await journal.readFile();
    for (const { pid, createdAt } of oldKernels) {
      expect(
        bytes.includes(Buffer.from(JSON.stringify({ pid, createdAt }))),
      ).toBe(true);
    }
  } finally {
    await journal.close();
  }
  // The PID is from the fixture's own child transport. The test never signals
  // a kernel or a process from a journal.
  const closed = new Promise<void>((resolve) => {
    first.client.onclose = resolve;
  });
  process.kill(first.pid, 'SIGKILL');
  await Promise.race([
    closed,
    once(AbortSignal.timeout(15_000), 'abort').then(() => {
      throw new Error('The fixture broker did not exit.');
    }),
  ]);
  await expect
    .poll(
      () =>
        oldKernels.every(
          ({ pid }) =>
            absent(pid) && (process.platform === 'win32' || absent(-pid)),
        ),
      { timeout: 15_000 },
    )
    .toBe(true);

  const second = await launchBroker(root);
  const after = ok(await second.call<CapabilitiesResult>('io_capabilities'));
  expect(after.brokerInstance).not.toBe(firstCaps.brokerInstance);
  expect(after.restartSessionCapacity).toMatchObject({
    held: 0,
    missingProof: 0,
  });
  expect(occupancy(after)).toMatchObject({
    used: 0,
    free: after.limits.sessions.maxAdmitted,
  });
  const newCells = await Promise.all(
    fronts.map((front) =>
      second.call<JsResult>(
        'js',
        {
          code: `console.log(${JSON.stringify(front)});`,
        },
        front,
      ),
    ),
  );
  newCells.forEach((result, index) =>
    expect(oldSessions).not.toContain(
      assertCell(result, fronts[index]!).sessionId,
    ),
  );
  expect(
    occupancy(ok(await second.call<CapabilitiesResult>('io_capabilities')))
      .used,
  ).toBe(fronts.length);
});

it('tells an over-capacity front how to wait, close its own session, or raise the cap', async () => {
  const limits = createDefaultLimits();
  limits.sessions.maxAdmitted = 1;
  const hub = await startForwardingHub({
    labels: ['owner', 'blocked'],
    limits,
    stampClients: true,
  });
  cleanup.push(() => hub.dispose());
  const owner = hub.byLabel('owner');
  const blocked = hub.byLabel('blocked');
  assertCell(
    await owner.call<JsResult>('js', { code: 'nodeRepl.write("owner");' }),
    'owner',
  );
  const mine = await owner.call<SessionDescriptor>('session_open');
  expect(mine).toMatchObject({
    ok: false,
    error: {
      code: 'CAPACITY_EXCEEDED',
      nextStep: expect.stringContaining('session_close'),
      sessionCapacity: {
        used: 1,
        limit: 1,
        holders: [
          expect.objectContaining({ own: true, handle: expect.any(String) }),
        ],
      },
    },
  });
  const refusal = await blocked.call<JsResult>('js', {
    code: 'nodeRepl.write("blocked");',
  });
  expect(refusal).toMatchObject({
    ok: false,
    error: {
      code: 'CAPACITY_EXCEEDED',
      nextStep: expect.stringContaining('NODE_REPL_IO_MAX_SESSIONS'),
      sessionCapacity: {
        used: 1,
        limit: 1,
        holders: [
          expect.objectContaining({
            own: false,
            label: null,
            ageMs: null,
            idleMs: null,
            idleWindowMs: null,
            implicit: true,
            expiresAt: null,
          }),
        ],
      },
    },
  });
  if (refusal.ok || mine.ok)
    throw new Error('Capacity refusal was not enforced.');
  const foreign = refusal.error.sessionCapacity!.holders[0]!;
  expect(foreign).not.toHaveProperty('handle');
  expect(refusal.error.nextStep).toMatch(/retry at \d{4}-\d{2}-\d{2}T/);
  expect(refusal.error.retryAfterMs).toBeGreaterThan(0);
  const own = mine.error.sessionCapacity!.holders[0]!.handle!;
  ok(await owner.call('session_close', { session: own }));
  assertCell(
    await blocked.call<JsResult>('js', { code: 'nodeRepl.write("admitted");' }),
    'admitted',
  );
});
