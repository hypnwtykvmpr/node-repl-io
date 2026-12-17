// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./diagnose-io.mjs', import.meta.url));
const run = promisify(execFile);
const scratch = [];

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'node-repl-doctor-cli-'));
  scratch.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    scratch.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function cli(root, ...args) {
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    LOCALAPPDATA: root,
  };
  for (const name of [
    'NODE_REPL_HUB_SERVERS',
    'NODE_REPL_IO_MAX_SESSIONS',
    'NODE_REPL_IO_DEFAULT_SESSION_IDLE_MS',
    'NODE_REPL_IO_REQUIRE_CLIENT_KEY',
  ]) {
    delete env[name];
  }
  env.NODE_REPL_IO_STATE_DIR = path.join(root, 'state-observation');
  try {
    return {
      code: 0,
      ...(await run(process.execPath, [script, ...args], {
        cwd: root,
        windowsHide: true,
        env,
        timeout: 30000,
      })),
    };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

it('routes --json, --client, --hub-servers and --route through the doctor CLI', async () => {
  const root = await fixture();
  const config = JSON.stringify({
    mcpServers: { 'node-repl': { command: 'node' } },
  });
  await writeFile(path.join(root, '.claude.json'), config);
  await mkdir(path.join(root, '.cursor'));
  await writeFile(path.join(root, '.cursor', 'mcp.json'), config);
  const hub = path.join(root, 'server-list.json');
  const hubBytes = JSON.stringify({ servers: { 'node-repl': {} } });
  await writeFile(hub, hubBytes);
  const methods = [];
  const route = '/fixture-repl';
  const server = createServer(async (req, res) => {
    if (req.url !== route || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const call = JSON.parse(Buffer.concat(chunks).toString());
    methods.push(call.method);
    if (call.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const result =
      call.method === 'initialize'
        ? {
            protocolVersion: call.params.protocolVersion,
            serverInfo: { name: 'node-repl', version: '1.0.0' },
            capabilities: { tools: {} },
          }
        : { tools: [{ name: 'js' }] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = 'http://127.0.0.1:' + server.address().port + route;
    const result = await cli(
      root,
      '--json',
      '--client',
      'claude',
      '--hub-servers',
      hub,
      '--route',
      url,
    );
    const payload = JSON.parse(result.stdout);
    expect(result.code).toBe(payload.ok ? 0 : 1);
    expect(payload.stages.registration).toMatchObject({ status: 'found' });
    expect(payload.registrations.map((entry) => entry.client).sort()).toEqual([
      'claude',
      'hub',
    ]);
    expect(payload.stages.route).toMatchObject({
      status: 'verified',
      scope: expect.stringContaining(url),
    });
    expect(methods).toContain('initialize');
    expect(methods).toContain('tools/list');
    expect(await readFile(hub, 'utf8')).toBe(hubBytes);
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}, 35000);

it('uses --dir and bypasses native load only when --no-smoke is set', async () => {
  const root = await fixture();
  const native = 'native/fixture-target';
  await mkdir(path.join(root, native), { recursive: true });
  const files = {
    [native + '/native-io.manifest.json']: JSON.stringify({
      addon: { file: 'not-a-native-addon.node' },
      worker: { file: 'not-a-worker.exe' },
    }),
    [native + '/not-a-native-addon.node']: 'text cannot load as an addon',
    [native + '/not-a-worker.exe']: 'text cannot run as a worker',
  };
  const sums = [];
  for (const [file, bytes] of Object.entries(files)) {
    await writeFile(path.join(root, file), bytes);
    sums.push(createHash('sha256').update(bytes).digest('hex') + '  ' + file);
  }
  await writeFile(path.join(root, 'SHA256SUMS'), sums.join('\n') + '\n');
  const withoutSmoke = await cli(root, '--dir', root, '--no-smoke');
  expect(withoutSmoke.code, withoutSmoke.stderr).toBe(0);
  expect(JSON.parse(withoutSmoke.stdout)).toMatchObject({
    ok: true,
    dir: root,
    checksums: { ok: true, count: 3 },
    smoke: null,
  });
  const withSmoke = await cli(root, '--dir', root);
  expect(withSmoke.code).toBe(1);
  expect(JSON.parse(withSmoke.stdout)).toMatchObject({
    ok: false,
    dir: root,
    checksums: { ok: true },
    smoke: { ok: false },
    reason: expect.stringMatching(/^smoke-failed:/),
  });
});

it('reports both modes on --help without attempting either mode', async () => {
  const result = await cli(await fixture(), '--help');
  expect(result.code).toBe(2);
  expect(result.stdout).toBe('');
  for (const flag of [
    '--dir',
    '--no-smoke',
    '--json',
    '--client',
    '--hub-servers',
    '--route',
  ]) {
    expect(result.stderr).toContain(flag);
  }
});
