/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A cold agent knows only what tools/list tells it. These tests call the
 * managed server the way an agent used to the original node-repl would: `js`
 * with just `code`, `js_reset` with nothing. Earlier tests all drove the server
 * with code that already knew the protocol, which is how a server no cold
 * agent could use passed every gate.
 *
 * Output assertions match whole text blocks exactly, never substrings of the
 * joined reply: the reply also carries IDs and a timestamp, which would make a
 * substring check pass by accident.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createExperimentalNodeReplMcpServer } from './experimental-server.js';
import { CLIENT_KEY_META } from './sessions/defaults.js';
import { sessionHandle } from './sessions/handles.js';
import { envelopeFromReply } from './io/mcp-response.js';
import { createDefaultLimits } from './io/limits.js';
import type { LimitSet, SessionDescriptor, SessionPage } from './io/types.js';
import { NodeReplKernelManager } from './kernel-manager.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

type Result = ReturnType<typeof CallToolResultSchema.parse>;

async function coldServer(
  options: {
    idleExpiryMs?: number;
    limits?: LimitSet;
    envBaseline?: NodeJS.ProcessEnv;
    now?: () => number;
    /** Reuse the durable state root, for a second broker over the same one. */
    stateRoot?: string;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-repl-cold-'));
  roots.push(root);
  const runtime = await createExperimentalNodeReplMcpServer(
    {
      cwd: root,
      homeDir: os.homedir(),
      tmpRootDir: path.join(root, 'kernels'),
      readableRoots: [root],
      moduleRoots: [path.join(root, 'vendor', 'node_modules')],
    },
    {
      stateDirectory:
        options.stateRoot === undefined
          ? path.join(root, 'state')
          : path.join(options.stateRoot, 'state'),
      nativeRoot: path.join(root, 'absent-native'),
      envBaseline: {},
      preloadCua: false,
      ...options,
    },
  );
  // A hub reaches the server over one connection for every agent on the
  // machine and tells them apart by the client key it stamps on each call.
  const client = new Client({ name: 'cold', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await runtime.server.connect(serverSide);
  await client.connect(clientSide);
  /** A caller on the connection; `key` is what a hub would stamp for it. */
  const agent = (key?: string) => ({
    call: async (tool: string, args: Record<string, unknown> = {}) =>
      CallToolResultSchema.parse(
        await client.callTool(
          {
            name: tool,
            arguments: args,
            ...(key === undefined ? {} : { _meta: { [CLIENT_KEY_META]: key } }),
          },
          CallToolResultSchema,
        ),
      ) as Result,
  });
  const dispose = async () => {
    await client.close();
    await runtime.dispose();
    await runtime.server.close();
  };
  return { runtime, client, agent, dispose };
}

/** Every text block, trimmed, so a check can require one block exactly. */
const blocks = (result: Result) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => (block as { text: string }).text.trim());

const sessionsOf = async (call: (tool: string) => Promise<Result>) =>
  (
    envelopeFromReply(await call('session_list')) as {
      result: {
        sessions: Array<{
          handle: string;
          label: string | null;
          state: string;
          expiresAt: string;
          lastActivityAt: string;
          activeJobs: number;
        }>;
      };
    }
  ).result.sessions;

describe('cold agent, original node-repl calls', () => {
  it('continues session_list at the cursor returned for the first page', async () => {
    const limits = createDefaultLimits();
    limits.records.paginationMax = 1;
    const server = await coldServer({ limits });
    try {
      const { call } = server.agent('page-owner');
      const ids: string[] = [];
      for (const label of ['first open', 'second open']) {
        const opened = envelopeFromReply(await call('session_open', { label }));
        expect(opened?.ok).toBe(true);
        if (!opened?.ok) throw new Error('The session did not open');
        ids.push((opened.result as SessionDescriptor).sessionId);
      }
      ids.sort();

      const first = envelopeFromReply(await call('session_list'));
      expect(first?.ok).toBe(true);
      if (!first?.ok) throw new Error('The first page failed');
      const firstPage = first.result as SessionPage;
      expect(firstPage.sessions.map((session) => session.sessionId)).toEqual([
        ids[0],
      ]);
      expect(firstPage.nextCursor).toBe(ids[0]);

      const next = envelopeFromReply(
        await call('session_list', { cursor: firstPage.nextCursor }),
      );
      expect(next?.ok).toBe(true);
      if (!next?.ok) throw new Error('The next page failed');
      const nextPage = next.result as SessionPage;
      expect(nextPage.sessions.map((session) => session.sessionId)).toEqual([
        ids[1],
      ]);
      expect(nextPage.nextCursor).toBeNull();
    } finally {
      await server.dispose();
    }
  });

  it('passes js timeoutMs and timeout_ms to the kernel with the same budget', async () => {
    const server = await coldServer();
    const exec = vi.spyOn(NodeReplKernelManager.prototype, 'exec');
    try {
      const { call } = server.agent();
      for (const timeoutField of ['timeoutMs', 'timeout_ms']) {
        const reply = await call('js', {
          code: 'nodeRepl.write("timeout alias witness");',
          [timeoutField]: 15_000,
        });
        expect(envelopeFromReply(reply)).toMatchObject({
          ok: true,
          result: { terminal: 'succeeded' },
        });
        expect(blocks(reply)).toContain('timeout alias witness');
      }
      expect(exec.mock.calls.map(([request]) => request.timeoutMs)).toEqual([
        15_000, 15_000,
      ]);
    } finally {
      exec.mockRestore();
      await server.dispose();
    }
  });

  it('reports the default capacity policy for empty overrides', async () => {
    const server = await coldServer({
      envBaseline: {
        NODE_REPL_IO_MAX_SESSIONS: '',
        NODE_REPL_IO_DEFAULT_SESSION_IDLE_MS: '',
      },
    });
    try {
      expect(
        envelopeFromReply(await server.agent().call('io_capabilities')),
      ).toMatchObject({
        ok: true,
        result: {
          limits: { sessions: { maxAdmitted: 16 } },
          sessionPolicy: {
            maxSessions: { value: 16, source: 'default' },
            defaultIdleMs: { value: 600000, source: 'default' },
          },
        },
      });
    } finally {
      await server.dispose();
    }
  });

  it.each([
    ['NODE_REPL_IO_MAX_SESSIONS', '0'],
    ['NODE_REPL_IO_DEFAULT_SESSION_IDLE_MS', ' '],
  ])('rejects a non-empty invalid override for %s', async (name, value) => {
    await expect(
      coldServer({ envBaseline: { [name]: value } }),
    ).rejects.toThrow(`${name} must be a decimal integer`);
  });

  it('guides a cold client at the configured shared-hub cap and gives defaults a separate idle window', async () => {
    let now = Date.now();
    const server = await coldServer({
      now: () => now,
      envBaseline: {
        NODE_REPL_IO_MAX_SESSIONS: '2',
        NODE_REPL_IO_DEFAULT_SESSION_IDLE_MS: '180000',
      },
    });
    try {
      const a = server.agent('client-a');
      const b = server.agent('client-b');
      const c = server.agent('client-c');
      const caps = envelopeFromReply(await a.call('io_capabilities'));
      expect(caps).toMatchObject({
        ok: true,
        result: {
          limits: {
            sessions: { maxAdmitted: 2 },
            operations: { activeGlobal: 16 },
            processes: { global: 128 },
          },
          sessionPolicy: {
            maxSessions: { value: 2, source: 'environment' },
            defaultIdleMs: { value: 180000, source: 'environment' },
          },
        },
      });
      expect(
        server.runtime.admission.diagnostics().capacity['js.admittedGlobal'],
      ).toBe(18);
      expect((await a.call('js', { code: '1;' })).isError).not.toBe(true);
      const explicit = envelopeFromReply(
        await b.call('session_open', { label: 'build workspace' }),
      );
      expect(explicit).toMatchObject({ ok: true });
      const sessions = await sessionsOf(a.call);
      const implicit = sessions.find((session) => session.label === 'default')!;
      const named = (await sessionsOf(b.call)).find(
        (session) => session.label === 'build workspace',
      )!;
      expect(
        Date.parse(implicit.expiresAt) - Date.parse(implicit.lastActivityAt),
      ).toBe(180000);
      expect(
        Date.parse(named.expiresAt) - Date.parse(named.lastActivityAt),
      ).toBe(3600000);
      expect(envelopeFromReply(await a.call('io_capabilities'))).toMatchObject({
        result: {
          sessionCapacity: {
            used: 2,
            limit: 2,
            free: 0,
            oldestExpiryAt: implicit.expiresAt,
          },
          restartSessionCapacity: { held: 0 },
        },
      });
      now += 30_000;
      const response = await a.call('session_open');
      const full = envelopeFromReply(response);
      expect(full).toMatchObject({
        ok: false,
        error: {
          code: 'CAPACITY_EXCEEDED',
          retryAfterMs: 150_000,
          sessionCapacity: {
            used: 2,
            limit: 2,
            holders: [
              expect.objectContaining({
                label: 'default',
                own: true,
                ageMs: expect.any(Number),
                idleMs: expect.any(Number),
                expiresAt: implicit.expiresAt,
                idleWindowMs: 180000,
                implicit: true,
              }),
              {
                label: null,
                own: false,
                ageMs: null,
                idleMs: null,
                idleWindowMs: null,
                expiresAt: null,
                implicit: false,
              },
            ],
          },
        },
      });
      expect(blocks(response).join('\n')).toContain('session_close');
      expect(blocks(response).join('\n')).toContain(implicit.handle);
      expect(blocks(response).join('\n')).not.toContain(named.handle);
      const unkeyed = envelopeFromReply(
        await server.agent().call('session_open'),
      );
      expect(unkeyed).toMatchObject({
        ok: false,
        error: {
          code: 'CAPACITY_EXCEEDED',
          retryAfterMs: 150_000,
          nextStep: expect.stringContaining('session_list allClients: true'),
          sessionCapacity: {
            holders: [
              expect.objectContaining({
                own: false,
                label: null,
                implicit: true,
              }),
              expect.objectContaining({
                own: false,
                label: null,
                implicit: false,
              }),
            ],
          },
        },
      });
      const unkeyedWire = JSON.stringify(unkeyed);
      for (const privateValue of [
        implicit.handle,
        named.handle,
        'build workspace',
      ])
        expect(unkeyedWire).not.toContain(privateValue);
      const coldRefusal = await c.call('js', { code: '1;' });
      expect(blocks(coldRefusal).join('\n')).toContain(implicit.expiresAt);
      expect(blocks(coldRefusal).join('\n')).toContain(
        'NODE_REPL_IO_MAX_SESSIONS',
      );
      expect(blocks(coldRefusal).join('\n')).not.toContain(implicit.handle);
    } finally {
      await server.dispose();
    }
  });

  it('gives a cold caller a usable handle and defaults session tools without opening another slot', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent('a');
      expect(envelopeFromReply(await call('io_list'))).toMatchObject({
        ok: false,
        error: { nextStep: expect.stringContaining('session_list') },
      });
      expect(await sessionsOf(call)).toHaveLength(0);
      const ran = await call('js', { code: 'console.log(42);' });
      const footer = blocks(ran).find((text) =>
        text.startsWith('JavaScript succeeded.'),
      )!;
      const handle = /session: (v1\.[^;]+);/.exec(footer)?.[1];
      const requestId = /request: ([^;]+);/.exec(footer)?.[1];
      expect(handle).toBe((await sessionsOf(call))[0]?.handle);
      expect(
        envelopeFromReply(await call('js_status', { requestId })),
      ).toMatchObject({ ok: true });
      expect(
        envelopeFromReply(await call('io_list', { session: handle })),
      ).toMatchObject({ ok: true });
      expect(
        envelopeFromReply(await call('io_list', { session: 's-not-a-handle' })),
      ).toMatchObject({
        ok: false,
        error: { nextStep: expect.stringContaining('session_list') },
      });
      expect(await sessionsOf(call)).toHaveLength(1);
    } finally {
      await server.dispose();
    }
  });

  it('advertises assigned start IDs and rejects bad IDs and unknown keys with guidance', async () => {
    const server = await coldServer();
    try {
      const tools = (await server.client.listTools()).tools;
      const required = (name: string) =>
        tools.find((tool) => tool.name === name)!.inputSchema.required ?? [];
      for (const name of [
        'io_run',
        'io_pipe_accept',
        'drain_begin',
        'desktop_acquire',
        'desktop_handoff',
        'desktop_pause',
        'desktop_resume',
      ])
        expect.soft(required(name)).not.toContain('requestId');
      for (const name of ['js_status', 'js_cancel', 'io_lookup'])
        expect.soft(required(name)).toContain('requestId');
      const { call } = server.agent();
      const refused = envelopeFromReply(
        await call('js', { code: '1;', operatr: true }),
      );
      expect.soft(refused).toMatchObject({
        ok: false,
        error: {
          code: 'ARGUMENT_INVALID',
          dimension: 'operatr',
          nextStep: expect.stringContaining('operatr'),
        },
      });
      const caps = envelopeFromReply(await call('io_capabilities')) as {
        result: { brokerInstance: string };
      };
      const args = {
        confirm: caps.result.brokerInstance,
        deadlineMs: 1000,
        onDeadline: 'abort',
      };
      expect
        .soft(
          envelopeFromReply(
            await call('drain_begin', {
              ...args,
              requestId: 'cbd15b04-90da-4136-b235-efd393a9d559',
            }),
          ),
        )
        .toMatchObject({
          ok: false,
          error: {
            code: 'ARGUMENT_INVALID',
            nextStep: expect.stringContaining('Omit requestId'),
          },
        });
      expect
        .soft(envelopeFromReply(await call('io_lookup', { requestId: 'bad' })))
        .toMatchObject({
          ok: false,
          error: {
            code: 'ARGUMENT_INVALID',
            nextStep: expect.stringContaining('earlier call'),
          },
        });
      const misspelled = await call('io_artifact_release', {
        receipt: 'f'.repeat(32),
        allClients: true,
      });
      expect.soft(envelopeFromReply(misspelled)).toMatchObject({
        ok: false,
        error: { code: 'ARGUMENT_INVALID', dimension: 'allClients' },
      });
      await call('js', { code: '1;' });
      const unopened = await call('io_pipe_accept', {
        listener: 'missing-listener',
      });
      expect
        .soft(blocks(unopened))
        .toContainEqual(expect.stringMatching(/^Assigned requestId: r1\./));
      const started = await call('drain_begin', args);
      expect.soft(envelopeFromReply(started)).toMatchObject({
        ok: true,
        result: { requestId: expect.stringMatching(/^r1\./) },
      });
    } finally {
      await server.dispose();
    }
  });

  it('reports a failed implicit close without interrupting transport shutdown', async () => {
    const server = await coldServer();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await server.agent('a').call('js', { code: 'console.log(42);' });
      vi.spyOn(server.runtime.registry, 'closeImplicit').mockResolvedValueOnce({
        ok: false,
        error: {
          code: 'INTERNAL',
          phase: 'close',
          retryable: false,
          message: 'fixture close refusal',
        },
      });
      await server.client.close();
      await expect
        .poll(() => warn.mock.calls)
        .toContainEqual([
          '[node-repl] Implicit session cleanup failed (INTERNAL).',
        ]);
    } finally {
      warn.mockRestore();
      await server.dispose();
    }
  });

  it('advertises default-session inputs and keeps administrative targeting explicit', async () => {
    const server = await coldServer();
    try {
      const tools = (await server.client.listTools()).tools;
      const tool = (name: string) => tools.find((t) => t.name === name)!;
      expect(tool('js').inputSchema.required).toEqual(['code']);
      expect(tool('js_reset').inputSchema.required ?? []).toEqual([]);
      expect(tool('session_open').inputSchema.required ?? []).toEqual([]);
      for (const name of ['js', 'js_reset', 'session_open'])
        expect(tool(name).annotations?.idempotentHint).toBe(false);
      for (const name of [
        'io_list',
        'io_status',
        'js_status',
        'desktop_acquire',
      ])
        expect(tool(name).inputSchema.required ?? []).not.toContain('session');
      for (const name of ['session_close', 'session_update', 'session_resume'])
        expect(tool(name).inputSchema.required).toContain('session');
      for (const name of ['js_status', 'js_cancel'])
        expect(tool(name).inputSchema.required).toContain('requestId');
      const describedLookup = (
        tool('js_status').inputSchema.properties as Record<
          string,
          { description?: string }
        >
      )['requestId']!.description;
      expect(describedLookup).toMatch(/earlier call/);
      // What a cold agent reads must match how the tools now behave.
      expect(tool('js').description).toMatch(/console.log/);
      expect(tool('js').description).not.toMatch(/handle/);
      expect(tool('js_reset').description).toMatch(/your default session/);
      const resetSession = (
        tool('js_reset').inputSchema.properties as Record<
          string,
          { description?: string }
        >
      )['session']!.description;
      expect(resetSession).toMatch(/reset/);
    } finally {
      await server.dispose();
    }
  });

  it('runs js with only code, keeps bindings, and resets with no arguments', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      const first = await call('js', {
        code: 'globalThis.answer = 41; console.log(answer + 1);',
      });
      expect(first.isError ?? false).toBe(false);
      expect(blocks(first)).toContain('42');
      expect(
        blocks(await call('js', { code: 'console.log(answer);' })),
      ).toContain('41');
      expect((await call('js_reset')).isError ?? false).toBe(false);
      expect(
        blocks(await call('js', { code: 'console.log(typeof answer);' })),
      ).toContain('undefined');
    } finally {
      await server.dispose();
    }
  });

  it('gives each hub client its own default session', async () => {
    const server = await coldServer();
    try {
      const a = server.agent('client-a');
      const b = server.agent('client-b');
      await a.call('js', { code: 'globalThis.mine = "a";' });
      expect(
        blocks(await b.call('js', { code: 'console.log(typeof mine);' })),
      ).toContain('undefined');
      await b.call('js', { code: 'globalThis.mine = "b";' });
      // A reset by one client never touches another client's session.
      await a.call('js_reset');
      expect(
        blocks(await b.call('js', { code: 'console.log(mine);' })),
      ).toContain('b');
      expect(
        blocks(await a.call('js', { code: 'console.log(typeof mine);' })),
      ).toContain('undefined');
    } finally {
      await server.dispose();
    }
  });

  it('opens one default per client for concurrent first calls', async () => {
    const server = await coldServer();
    try {
      const a = server.agent('client-a');
      const results = await Promise.all(
        ['1', '2', '3'].map((n) =>
          a.call('js', { code: `console.log(${n});` }),
        ),
      );
      results.forEach((result, i) =>
        expect(blocks(result)).toContain(`${i + 1}`),
      );
      const defaults = (await sessionsOf(a.call)).filter(
        (s) => s.label === 'default' && s.state === 'open',
      );
      expect(defaults).toHaveLength(1);
    } finally {
      await server.dispose();
    }
  });

  it('reopens a closed default and says earlier variables are gone', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      await call('js', { code: 'globalThis.kept = 1;' });
      const defaultHandle = (await sessionsOf(call)).find(
        (s) => s.label === 'default',
      )!.handle;
      expect(
        (await call('session_close', { session: defaultHandle })).isError ??
          false,
      ).toBe(false);
      const again = await call('js', { code: 'console.log(typeof kept);' });
      expect(again.isError ?? false).toBe(false);
      expect(blocks(again)).toContain('undefined');
      expect(blocks(again).join('\n')).toMatch(/variables are gone/);
    } finally {
      await server.dispose();
    }
  });

  it('reopens an idle-expired default on the first call instead of failing it', async () => {
    const server = await coldServer({ idleExpiryMs: 300 });
    try {
      const { call } = server.agent();
      await call('js', { code: 'globalThis.before = 1;' });
      await new Promise((resolve) => setTimeout(resolve, 600));
      const after = await call('js', { code: 'console.log(typeof before);' });
      expect(after.isError ?? false).toBe(false);
      expect(blocks(after)).toContain('undefined');
      expect(blocks(after).join('\n')).toMatch(/variables are gone/);
    } finally {
      await server.dispose();
    }
  });

  it('retires implicit sessions on transport close while leaving explicit sessions alone', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent('departing');
      expect((await call('js', { code: '1;' })).isError).not.toBe(true);
      const explicit = envelopeFromReply(
        await call('session_open', { label: 'explicit' }),
      );
      expect(explicit).toMatchObject({ ok: true });
      expect(
        server.runtime.admission.diagnostics().reservations[
          'sessions.admitted'
        ],
      ).toBe(2);
      await server.client.close();
      await expect
        .poll(
          () =>
            server.runtime.admission.diagnostics().reservations[
              'sessions.admitted'
            ],
          { timeout: 12_000 },
        )
        .toBe(1);
      const descriptors = await server.runtime.registry.list({
        clientKey: 'departing',
        includeClosed: true,
      });
      expect(descriptors).toMatchObject({
        ok: true,
        result: {
          sessions: expect.arrayContaining([
            expect.objectContaining({ label: 'default', state: 'closed' }),
            expect.objectContaining({ label: 'explicit', state: 'open' }),
          ]),
        },
      });
    } finally {
      await server.dispose();
    }
  });

  it('uses a fresh implicit session when the same server accepts a new transport', async () => {
    const server = await coldServer();
    const second = new Client({ name: 'reconnected', version: '1' });
    try {
      const first = server.agent('client-a');
      const written = await first.call('js', {
        code: 'globalThis.oldDefault = 71; console.log(oldDefault);',
      });
      expect(blocks(written)).toContain('71');
      const [original] = await sessionsOf(first.call);
      expect(original?.state).toBe('open');

      await server.client.close();
      const [front, back] = InMemoryTransport.createLinkedPair();
      await server.runtime.server.connect(back);
      await second.connect(front);
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        CallToolResultSchema.parse(
          await second.callTool(
            { name, arguments: args, _meta: { [CLIENT_KEY_META]: 'client-a' } },
            CallToolResultSchema,
          ),
        );
      const result = await call('js', {
        code: 'console.log(typeof oldDefault);',
      });
      expect(result.isError ?? false).toBe(false);
      expect(blocks(result)).toContain('undefined');
      expect(await sessionsOf(call)).toMatchObject([
        { state: 'open', handle: expect.not.stringMatching(original!.handle) },
      ]);
      await expect
        .poll(
          () =>
            server.runtime.admission.diagnostics().reservations[
              'sessions.admitted'
            ],
        )
        .toBe(1);
    } finally {
      await second.close();
      await server.dispose();
    }
  });

  it('treats js_reset with no default as nothing to do, without opening one', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent('fresh');
      const reset = await call('js_reset');
      expect(reset.isError ?? false).toBe(false);
      expect(await sessionsOf(call)).toHaveLength(0);
    } finally {
      await server.dispose();
    }
  });

  it('answers the recorded first-contact call with exactly what to send, and the plain call works', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      const replay = await call('js', {
        code: "console.log('Node REPL ready')",
        title: 'Check Node REPL session routing',
        session: '01a22476-5640-7dc0-8f17-dfb82948f6cf',
        requestId: 'hermes-repl-routing-check-20261207',
      });
      // The invented values are refused before anything runs, and the reply
      // says exactly what to send instead.
      expect(replay.isError).toBe(true);
      expect(blocks(replay).join(' ')).toMatch(/Leave session out/);
      const fixed = await call('js', {
        code: "console.log('Node REPL ready')",
      });
      expect(blocks(fixed)).toContain('Node REPL ready');
    } finally {
      await server.dispose();
    }
  });

  it('never re-runs an explicit requestId retried after a reset', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      const requestId = `r1.${server.runtime.admission.retryTimestamp()}.${'ab'.repeat(16)}`;
      const code = 'globalThis.n = (globalThis.n ?? 0) + 1; console.log(n);';
      const original = await call('js', { code, requestId });
      expect(blocks(original)).toContain('1');
      await call('js_reset');
      const retried = await call('js', { code, requestId });
      // The retry is not run again in the reset kernel; it reports that the
      // session it ran on was reset since.
      expect(retried.isError).toBe(true);
      expect(blocks(retried).join(' ')).toMatch(/generation/);
      expect(
        blocks(await call('js', { code: 'console.log(typeof n);' })),
      ).toContain('undefined');
    } finally {
      await server.dispose();
    }
  });

  it('routes a retry of a queued-then-withdrawn request to its original session after a reset', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      const requestId = `r1.${server.runtime.admission.retryTimestamp()}.${'ef'.repeat(16)}`;
      const busy = call('js', {
        code: 'await new Promise((resolve) => setTimeout(resolve, 1500));',
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const withdrawn = await call('js', {
        requestId,
        code: 'console.log("late");',
        queueTimeoutMs: 100,
      });
      expect(withdrawn.isError).toBe(true);
      await busy;
      await call('js_reset');
      const retried = await call('js', {
        requestId,
        code: 'console.log("late");',
      });
      expect(retried.isError).toBe(true);
      const text = blocks(retried).join(' ');
      expect(text).toMatch(/since been reset/);
      expect(text).not.toMatch(/REQUEST_CONFLICT/);
    } finally {
      await server.dispose();
    }
  });

  it('never pins one client requestId to another client that collided with it', async () => {
    const server = await coldServer();
    try {
      const a = server.agent('client-a');
      const b = server.agent('client-b');
      const requestId = `r1.${server.runtime.admission.retryTimestamp()}.${'12'.repeat(16)}`;
      expect(
        blocks(await a.call('js', { requestId, code: 'console.log("a");' })),
      ).toContain('a');
      await b.call('js', { code: 'console.log(0);' });
      const collided = await b.call('js', {
        requestId,
        code: 'console.log("b");',
      });
      expect(collided.isError).toBe(true);
      await b.call('js_reset');
      const again = await b.call('js', {
        requestId,
        code: 'console.log("b");',
      });
      expect(again.isError).toBe(true);
      // Plain conflict, never the stale-route notice meant for the owner.
      expect(blocks(again).join(' ')).toMatch(/REQUEST_CONFLICT/);
      expect(blocks(again).join(' ')).not.toMatch(/since been reset/);
    } finally {
      await server.dispose();
    }
  });

  it('routes a retry with session left out back to the generation an explicit call ran on', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      await call('js', { code: 'console.log(0);' });
      const handle = (await sessionsOf(call)).find(
        (s) => s.label === 'default',
      )!.handle;
      const requestId = `r1.${server.runtime.admission.retryTimestamp()}.${'34'.repeat(16)}`;
      const code = 'console.log("once");';
      expect(
        blocks(await call('js', { session: handle, requestId, code })),
      ).toContain('once');
      for (let round = 0; round < 2; round++) {
        await call('js_reset');
        const retried = await call('js', { requestId, code });
        expect(retried.isError).toBe(true);
        const text = blocks(retried).join(' ');
        expect(text).toMatch(/since been reset/);
        expect(text).not.toMatch(/REQUEST_CONFLICT/);
      }
    } finally {
      await server.dispose();
    }
  });

  it('keeps the proven route when the same ID arrives with a foreign handle', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      const requestId = `r1.${server.runtime.admission.retryTimestamp()}.${'56'.repeat(16)}`;
      const code = 'console.log("mine");';
      expect(blocks(await call('js', { requestId, code }))).toContain('mine');
      const own = (
        envelopeFromReply(await call('session_list')) as {
          result: {
            sessions: Array<{
              label: string | null;
              sessionId: string;
              generation: number;
              brokerInstance: string;
            }>;
          };
        }
      ).result.sessions.find((s) => s.label === 'default')!;
      const foreign = sessionHandle(own.sessionId as never, own.generation, {
        hostId: 'other-host' as never,
        brokerInstance: own.brokerInstance as never,
      });
      const refused = await call('js', { session: foreign, requestId, code });
      expect(refused.isError).toBe(true);
      await call('js_reset');
      const retried = await call('js', { requestId, code });
      expect(blocks(retried).join(' ')).toMatch(/since been reset/);
    } finally {
      await server.dispose();
    }
  });

  it('lets a requestId refused before admission run fresh after a reset', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      const requestId = `r1.${server.runtime.admission.retryTimestamp()}.${'cd'.repeat(16)}`;
      await call('js', { code: 'console.log(0);' });
      const tooLong = await call('js', {
        requestId,
        code: 'x'.repeat(10_000_000),
      });
      expect(tooLong.isError).toBe(true);
      await call('js_reset');
      const fresh = await call('js', {
        requestId,
        code: 'console.log("ran");',
      });
      expect(fresh.isError ?? false).toBe(false);
      expect(blocks(fresh)).toContain('ran');
    } finally {
      await server.dispose();
    }
  });

  it('refuses implicit defaults on a hub that sends no client key', async () => {
    process.env['NODE_REPL_IO_REQUIRE_CLIENT_KEY'] = '1';
    let server: Awaited<ReturnType<typeof coldServer>> | undefined;
    try {
      server = await coldServer();
      const unkeyed = await server
        .agent()
        .call('js', { code: 'console.log(1);' });
      expect(unkeyed.isError).toBe(true);
      expect(blocks(unkeyed).join(' ')).toMatch(/did not identify your client/);
      expect(await sessionsOf(server.agent().call)).toHaveLength(0);
      const keyed = await server.agent('client-a').call('js', {
        code: 'console.log(2);',
      });
      expect(blocks(keyed)).toContain('2');
    } finally {
      delete process.env['NODE_REPL_IO_REQUIRE_CLIENT_KEY'];
      await server?.dispose();
    }
  });

  it('never opens a session from a read-only call', async () => {
    const server = await coldServer();
    try {
      const { call } = server.agent();
      const listed = await call('io_list');
      expect(listed.isError).toBe(true);
      expect(await sessionsOf(call)).toHaveLength(0);
    } finally {
      await server.dispose();
    }
  });
});

describe('client isolation on a shared hub', () => {
  const envelope = async (reply: Promise<Result>) =>
    envelopeFromReply(await reply) as unknown as {
      ok: boolean;
      result?: any;
      error?: { code?: string; message?: string };
    };

  const openedBy = async (
    server: Awaited<ReturnType<typeof coldServer>>,
    key: string,
  ) => {
    const opened = (await envelope(
      server.agent(key).call('session_open', {
        requestId: `r1.${server.runtime.admission.retryTimestamp()}.${'aa'.repeat(16)}`,
        cwd: server.runtime.registry ? process.cwd() : process.cwd(),
      }),
    )) as { result: { handle: string; sessionId: string } };
    return opened.result;
  };

  it('hides one client’s session from another and refuses every way in', async () => {
    const server = await coldServer();
    try {
      const mine = await openedBy(server, 'k1');
      const other = server.agent('k2');
      const listed = (await envelope(other.call('session_list'))) as {
        result: {
          sessions: Array<{ sessionId: string }>;
          otherClients: { open: number; idle: number; reclaimable: number };
        };
      };
      expect(listed.result.sessions.map((s) => s.sessionId)).not.toContain(
        mine.sessionId,
      );
      expect(listed.result.otherClients).toEqual({
        open: 1,
        idle: 1,
        reclaimable: 0,
      });
      expect(
        await envelope(other.call('session_list', { allClients: true })),
      ).toMatchObject({
        ok: true,
        result: {
          sessions: [
            expect.objectContaining({
              sessionId: mine.sessionId,
              owner: 'other',
            }),
          ],
        },
      });
      const stale = mine.handle.replace(
        /\.(\d+)$/,
        (_match, generation: string) => `.${Number(generation) + 1}`,
      );
      const attempts: Array<[string, Record<string, unknown>]> = [
        ['session_close', { session: mine.handle }],
        ['session_close', { session: stale }],
        ['session_resume', { session: mine.handle }],
        [
          'js',
          {
            session: mine.handle,
            requestId: 'r1.1.' + 'cd'.repeat(16),
            code: '1',
          },
        ],
        ['js_reset', { session: mine.handle }],
        ['session_update', { session: mine.handle, cwd: process.cwd() }],
      ];
      for (const [tool, args] of attempts) {
        const reply = await other.call(tool, args);
        expect(reply.isError, tool).toBe(true);
        expect(blocks(reply).join(' '), tool).toMatch(/Unknown session handle/);
      }
      const alive = await server.agent('k1').call('js', {
        session: mine.handle,
        requestId: `r1.${server.runtime.admission.retryTimestamp()}.${'ab'.repeat(16)}`,
        code: 'console.log("alive");',
      });
      expect(blocks(alive)).toContain('alive');
    } finally {
      await server.dispose();
    }
  });

  it('keeps unstamped single-client use unchanged', async () => {
    const server = await coldServer();
    try {
      const mine = await openedBy(server, '');
      const listed = (await envelope(
        server.agent('').call('session_list'),
      )) as { result: { sessions: Array<{ sessionId: string }> } };
      expect(listed.result.sessions.map((s) => s.sessionId)).toContain(
        mine.sessionId,
      );
      const closed = await envelope(
        server.agent('').call('session_close', { session: mine.handle }),
      );
      expect(closed.ok).toBe(true);
    } finally {
      await server.dispose();
    }
  });

  it('lets an operator reclaim an idle foreign session and refuses a busy one', async () => {
    let now = Number(new Date('2026-12-08T12:00:00Z'));
    const server = await coldServer({ now: () => now });
    try {
      const mine = await openedBy(server, 'k1');
      const operator = server.agent('k2');
      const owner = server.agent('k1');
      const close = () =>
        envelope(
          operator.call('session_close', {
            session: mine.handle,
            operator: true,
          }),
        );
      now += 5 * 60_000;
      expect(await close()).toMatchObject({
        ok: false,
        error: {
          code: 'REQUEST_CONFLICT',
          message: expect.stringContaining('was active'),
          retryAfterMs: 5 * 60_000,
          nextStep: expect.stringContaining('retryAfterMs'),
        },
      });

      const releaseFile = path.join(
        os.tmpdir(),
        `operator-close-${randomUUID()}`,
      );
      const busy = owner.call('js', {
        session: mine.handle,
        requestId: `r1.${server.runtime.admission.retryTimestamp()}.${'ba'.repeat(16)}`,
        code: `const { access } = await import('node:fs/promises');
          for (;;) {
            try { await access(${JSON.stringify(releaseFile)}); break; }
            catch { await new Promise(resolve => setTimeout(resolve, 10)); }
          }
          console.log('finished');`,
      });
      try {
        await expect
          .poll(
            async () => {
              const listed = await sessionsOf(owner.call);
              return listed.find(({ handle }) => handle === mine.handle)
                ?.activeJobs;
            },
            { timeout: 5000 },
          )
          .toBe(1);
        now += 11 * 60_000;
        expect(await close()).toMatchObject({
          ok: false,
          error: {
            code: 'REQUEST_CONFLICT',
            message: expect.stringContaining('has active work'),
          },
        });
      } finally {
        try {
          fs.writeFileSync(releaseFile, '', { flag: 'wx' });
          expect(blocks(await busy)).toContain('finished');
        } finally {
          fs.rmSync(releaseFile, { force: true });
        }
      }
      now += 11 * 60_000;
      const closed = (await envelope(
        operator.call('session_close', {
          session: mine.handle,
          operator: true,
        }),
      )) as unknown as { ok: boolean; result: { operator?: true } };
      expect(closed.ok).toBe(true);
      expect(closed.result.operator).toBe(true);
    } finally {
      await server.dispose();
    }
  });
});

describe('client isolation on persisted records', () => {
  const call = async (
    agent: {
      call: (tool: string, args?: Record<string, unknown>) => Promise<Result>;
    },
    tool: string,
    args: Record<string, unknown> = {},
  ) =>
    envelopeFromReply(await agent.call(tool, args)) as unknown as {
      ok: boolean;
      result?: any;
      error?: { code?: string };
    };

  it('hides another client’s session descriptor in a lookup', async () => {
    const server = await coldServer();
    try {
      const requestId = `r1.${server.runtime.admission.retryTimestamp()}.${'fe'.repeat(16)}`;
      await call(server.agent('k1'), 'session_open', {
        requestId,
        cwd: process.cwd(),
      });
      const foreign = await call(server.agent('k2'), 'io_lookup', {
        requestId,
      });
      expect(foreign.ok).toBe(true);
      expect(foreign.result).toEqual({
        lookupKind: 'unknown-or-expired',
        requestId,
      });
      const mine = await call(server.agent('k1'), 'io_lookup', { requestId });
      expect(mine.result.lookupKind).toBe('session');
      // N2: the same rule for an unstamped caller. A live stamped session has an
      // owner worth protecting, so '' does not see its record either.
      const unstamped = await call(server.agent(''), 'io_lookup', {
        requestId,
      });
      expect(unstamped.result).toEqual({
        lookupKind: 'unknown-or-expired',
        requestId,
      });
    } finally {
      await server.dispose();
    }
  });
});

describe('operator authorization paths', () => {
  const envelope = async (reply: Promise<Result>) =>
    envelopeFromReply(await reply) as unknown as {
      ok: boolean;
      result?: any;
      error?: { code?: string; message?: string };
    };

  it('requires the operator flag for drain control and forwards it cleanly', async () => {
    const server = await coldServer();
    try {
      const agent = server.agent('k1');
      const requestId = `r1.${server.runtime.admission.retryTimestamp()}.${'ca'.repeat(16)}`;
      const caps = await envelope(agent.call('io_capabilities'));
      expect(caps.ok).toBe(true);
      const confirm = caps.result.brokerInstance as string;
      const refused = await envelope(
        agent.call('drain_begin', {
          requestId,
          deadlineMs: 1_000,
          onDeadline: 'abort',
          confirm,
        }),
      );
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe('REQUEST_CONFLICT');
      const wrongBroker = await envelope(
        agent.call('drain_begin', {
          requestId,
          deadlineMs: 1_000,
          onDeadline: 'abort',
          confirm: 'another-broker',
          operator: true,
        }),
      );
      expect(wrongBroker.error?.code).toBe('ARGUMENT_INVALID');
      // With the flag the controller sees only its own fields: the operator
      // switch is stripped before the strict schema runs.
      const begun = await envelope(
        agent.call('drain_begin', {
          requestId,
          deadlineMs: 1_000,
          onDeadline: 'abort',
          confirm,
          operator: true,
        }),
      );
      expect(begun.error?.code).not.toBe('ARGUMENT_INVALID');
      expect(begun.ok).toBe(true);
      const status = await envelope(
        agent.call('drain_status', { requestId: `${requestId}.2` }),
      );
      expect(status.error?.code).not.toBe('REQUEST_CONFLICT');
    } finally {
      await server.dispose();
    }
  });

  it('answers a foreign handle exactly as an unknown one, after argument checks', async () => {
    const server = await coldServer();
    try {
      const opened = (await envelope(
        server.agent('k1').call('session_open', {
          requestId: `r1.${server.runtime.admission.retryTimestamp()}.${'cb'.repeat(16)}`,
          cwd: process.cwd(),
        }),
      )) as { result: { handle: string } };
      const foreign = await envelope(
        server.agent('k2').call('js', {
          session: opened.result.handle,
          requestId: 'not-a-request-id',
          code: '1',
        }),
      );
      const unknown = await envelope(
        server
          .agent('k2')
          .call('js', { requestId: 'not-a-request-id', code: '1' }),
      );
      // A substituted absent handle travels the same path, so a malformed ID
      // reports the same argument error instead of confirming the session.
      expect(foreign.error?.code).toBe(unknown.error?.code);
      expect(foreign.error?.message).toBe(unknown.error?.message);
    } finally {
      await server.dispose();
    }
  });
});

describe('handoff target isolation', () => {
  const envelope = async (reply: Promise<Result>) =>
    envelopeFromReply(await reply) as unknown as {
      ok: boolean;
      result?: any;
      error?: { code?: string; message?: string };
    };

  it('refuses a handoff to another client’s session exactly like an unknown one', async () => {
    const server = await coldServer();
    try {
      const opened = (await envelope(
        server.agent('k1').call('session_open', {
          requestId: `r1.${server.runtime.admission.retryTimestamp()}.${'da'.repeat(16)}`,
          cwd: process.cwd(),
        }),
      )) as { result: { handle: string } };
      const mine = (await envelope(
        server.agent('k2').call('session_open', {
          requestId: `r1.${server.runtime.admission.retryTimestamp()}.${'db'.repeat(16)}`,
          cwd: process.cwd(),
        }),
      )) as { result: { handle: string } };
      const lease = 'ls-handoff-fixture';
      const toForeign = await envelope(
        server.agent('k2').call('desktop_handoff', {
          session: mine.result.handle,
          leaseId: lease,
          toSession: opened.result.handle,
          requestId: `r1.${server.runtime.admission.retryTimestamp()}.${'dc'.repeat(16)}`,
        }),
      );
      const toUnknown = await envelope(
        server.agent('k2').call('desktop_handoff', {
          session: mine.result.handle,
          leaseId: lease,
          toSession: server.runtime.registry.absentHandle(),
          requestId: `r1.${server.runtime.admission.retryTimestamp()}.${'dd'.repeat(16)}`,
        }),
      );
      expect(toForeign.ok).toBe(false);
      expect(toForeign.error?.code).toBe(toUnknown.error?.code);
      expect(toForeign.error?.message).toBe(toUnknown.error?.message);
    } finally {
      await server.dispose();
    }
  });
});
