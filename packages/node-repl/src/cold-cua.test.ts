/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createExperimentalNodeReplMcpServer } from './experimental-server.js';
import { envelopeFromReply } from './io/mcp-response.js';
import type { JsResult, SessionDescriptor } from './io/types.js';

vi.mock('./io/state-root-protection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./io/state-root-protection.js')>()),
  protectStateRoot: vi.fn(),
}));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 's14-cua-'));
  roots.push(root);
  return root;
}
function context(root: string) {
  return {
    cwd: root,
    homeDir: os.homedir(),
    tmpRootDir: path.join(root, 'tmp'),
    readableRoots: [root],
    moduleRoots: [],
  };
}
function payload<T>(value: CallToolResult): T {
  const envelope = envelopeFromReply(value);
  if (envelope?.ok !== true) throw new Error(JSON.stringify(envelope));
  return envelope.result as T;
}
let serial = 0;
function requestId(now: number): string {
  return 'r1.' + now + '.' + (++serial).toString(16).padStart(32, '0');
}
it('S14 evaluates the first CUA observation without a manually acquired lease', async () => {
  const root = fixture();
  const facade = `export function createCua(runtime) {
      return {
        rewriteDocumentation() {},
        async getState() {
          runtime.write('S14_FAKE_DESKTOP_STATE');
          return 'fixture';
        },
        async getApp() {
          return {
            async getAXState() { return '[1] fake button'; },
            async click(element) { runtime.write('S14_CLICK_' + element); }
          };
        }
      };
    }`;
  const moduleUrl = (code: string): string =>
    `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  const loader = moduleUrl(`
      export async function resolve(name, context, next) {
        if (name === '@qwen-code/cua-sdk/runtime')
          return { url: ${JSON.stringify(moduleUrl(facade))}, shortCircuit: true };
        return next(name, context);
      }
    `);
  const preload = moduleUrl(`import { register } from 'node:module';
      register(${JSON.stringify(loader)}, import.meta.url);`);
  const runtime = await createExperimentalNodeReplMcpServer(context(root), {
    stateDirectory: path.join(root, 'state'),
    nativeRoot: path.join(root, 'absent-native'),
    envBaseline: { NODE_OPTIONS: `--import=${preload}` },
    preloadCua: true,
  });
  const client = new Client({ name: 'cold-cua', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await runtime.server.connect(serverSide);
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }, CallToolResultSchema),
    );
  const id = () => requestId(runtime.admission.retryTimestamp());
  try {
    const session = payload<SessionDescriptor>(
      await call('session_open', { cwd: root, requestId: id() }),
    );
    const first = payload<JsResult>(
      await call('js', {
        code: 'await cua.getState()',
      }),
    );
    expect(first).toMatchObject({
      terminal: 'succeeded',
      text: 'S14_FAKE_DESKTOP_STATE',
    });
    const observed = payload<JsResult>(
      await call('js', {
        code: "const app = await cua.getApp('Fixture'); nodeRepl.write(await app.getAXState());",
      }),
    );
    expect(observed.terminal).toBe('succeeded');
    expect(observed.text).toContain('[1] fake button');
    expect(
      payload<JsResult>(await call('js', { code: 'await app.click(1)' })),
    ).toMatchObject({ terminal: 'succeeded', text: 'S14_CLICK_1' });
    expect(payload(await call('desktop_status', {}))).toMatchObject({
      state: 'held',
      automaticPaused: false,
      inFlightActions: 0,
    });
    const explicit = await call('desktop_acquire', {
      session: session.handle,
      requestId: id(),
    });
    expect(envelopeFromReply(explicit)).toMatchObject({ ok: true });
    const manual = payload<{ leaseId: string }>(explicit);
    const operator = payload<SessionDescriptor>(
      await call('session_open', { cwd: root, requestId: id() }),
    );
    expect(
      envelopeFromReply(
        await call('desktop_pause', {
          session: operator.handle,
          requestId: id(),
        }),
      ),
    ).toMatchObject({ ok: true });
    expect(payload(await call('desktop_status', {}))).toMatchObject({
      automaticPaused: true,
      state: 'held',
    });
    await call('desktop_release', {
      session: session.handle,
      leaseId: manual.leaseId,
    });
    const paused = payload<JsResult>(
      await call('js', {
        code: 'await cua.getState()',
      }),
    );
    expect(paused.terminal).toBe('failed');
    expect(paused.text).toMatch(/automatic desktop.*paused/i);
    const refusalRealm = payload<JsResult>(
      await call('js', {
        code: 'try { await cua.getState(); } catch (error) { nodeRepl.write(error instanceof Error ? "cell-error" : "foreign-error"); }',
      }),
    );
    expect(refusalRealm.text).toBe('cell-error');
    await call('desktop_resume', { session: session.handle, requestId: id() });
    expect(
      payload<JsResult>(
        await call('js', {
          code: 'await cua.getState()',
        }),
      ),
    ).toMatchObject({ terminal: 'succeeded', text: 'S14_FAKE_DESKTOP_STATE' });
    const stale = payload<JsResult>(
      await call('js', { code: 'await app.click(1)' }),
    );
    expect(stale.terminal).toBe('failed');
    expect(stale.text).toMatch(/earlier desktop lease or epoch/);
  } finally {
    await client.close();
    await runtime.dispose();
    await runtime.server.close();
  }
});
