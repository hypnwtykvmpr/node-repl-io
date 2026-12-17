/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const run = promisify(execFile);
const route = '/servers/node-repl/mcp';
const clientName = 'setup-probe';
let fixture: string;
let checkout: string;
let outside: string;
let hook: string;
let entry: string;
let defaultRoot: string;
let developmentRoot: string | null;
let replies:
  | 'ok'
  | 'sse'
  | 'error'
  | 'other'
  | 'redirect'
  | 'disconnect'
  | 'recover';
let requests: string[];
let initializeAt: number[];
let doctorMethods: string[];
let server: ReturnType<typeof createServer>;
let hub: string;

beforeAll(async () => {
  fixture = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'node-repl-setup-')),
  );
  checkout = path.join(fixture, 'checkout');
  outside = path.join(fixture, 'outside');
  defaultRoot =
    process.platform === 'win32'
      ? path.join(fixture, 'node-repl-io')
      : process.platform === 'darwin'
        ? path.join(fixture, 'Library', 'Application Support', 'node-repl-io')
        : path.join(fixture, 'node-repl-io');
  entry = path.join(checkout, 'packages/node-repl/dist/experimental.js');
  developmentRoot = ['darwin-x64', 'linux-arm64'].includes(
    process.platform + '-' + process.arch,
  )
    ? path.join(path.dirname(entry), 'native')
    : null;
  mkdirSync(path.dirname(entry), { recursive: true });
  mkdirSync(outside);
  for (const file of [
    'package.json',
    'scripts/setup.mjs',
    'scripts/windows-elevation.mjs',
    'scripts/windows-state-root.mjs',
    'packages/node-repl/scripts/setup-state.mjs',
  ]) {
    const destination = path.join(checkout, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, file), destination);
  }
  writeFileSync(entry, 'console.log(process.cwd());\n');
  writeFileSync(path.join(path.dirname(entry), 'index.js'), '');
  mkdirSync(path.join(path.dirname(entry), 'io'));
  writeFileSync(
    path.join(path.dirname(entry), 'io/native-ownership.js'),
    'export const loadOwnershipBootstrap = () => ({available:true, bootstrap:{}});',
  );
  // Stub only the expensive command boundaries. Any unexpected child refuses
  // the fixture rather than installing, compiling or running a real service.
  hook = path.join(fixture, 'setup-stub.mjs');
  writeFileSync(
    hook,
    `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
child.spawnSync = (command) => {
  if (/^(corepack|cargo)( |$)/.test(command) ||
      /whoami\\.exe$/i.test(command) || command === process.execPath) {
    return {status: 0, stdout: ''};
  }
  throw new Error('Unexpected setup child: ' + command);
};
child.execFileSync = () => { throw new Error('Unexpected setup execFileSync'); };
syncBuiltinESMExports();
const fetchReal = globalThis.fetch;
globalThis.fetch = (value, init) => {
  const url = new URL(value);
  const mapDefault = process.env.SETUP_TEST_MAP_DEFAULT === '1' &&
    url.origin === 'http://127.0.0.1:8790';
  if (!mapDefault && url.hostname !== 'hub.example.test') return fetchReal(value, init);
  return fetchReal(new URL(url.pathname, process.env.SETUP_TEST_LOOPBACK), init);
};`,
  );

  server = createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.method === 'DELETE') {
      response.writeHead(204).end();
      return;
    }
    if (request.url === '/status') {
      response.writeHead(200).end('node-repl');
      return;
    }
    if (request.url !== route || request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const call = JSON.parse(Buffer.concat(chunks).toString());
    if (
      call.params?.clientInfo?.name === 'node-repl-doctor' ||
      call.method === 'tools/list' ||
      call.method === 'notifications/initialized'
    ) {
      doctorMethods.push(call.method);
      if (call.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: call.id,
          result:
            call.method === 'initialize'
              ? {
                  protocolVersion: call.params.protocolVersion,
                  serverInfo: { name: 'node-repl' },
                  capabilities: { tools: {} },
                }
              : { tools: [{ name: 'js' }] },
        }),
      );
      return;
    }
    if (
      call.method !== 'initialize' ||
      call.params?.clientInfo?.name !== clientName
    ) {
      response.writeHead(400).end();
      return;
    }
    if (replies === 'redirect') {
      response.writeHead(307, { location: '/redirect-target' }).end();
      return;
    }
    initializeAt.push(performance.now());
    if (
      replies === 'disconnect' ||
      (replies === 'recover' && initializeAt.length === 1)
    ) {
      response.destroy();
      return;
    }
    const reply =
      replies === 'error'
        ? {
            jsonrpc: '2.0',
            id: call.id,
            error: { code: -32603, message: 'fixture refusal' },
          }
        : {
            jsonrpc: '2.0',
            id: call.id,
            result: {
              protocolVersion: call.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: {
                name: replies === 'other' ? 'other-server' : 'node-repl',
                version: '1.0.0',
              },
            },
          };
    if (replies === 'sse') {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'mcp-session-id': 'fixture-session',
      });
      response.end(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
    } else {
      response.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': 'fixture-session',
      });
      response.end(JSON.stringify(reply));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  hub = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (server?.listening) {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  if (fixture) rmSync(fixture, { recursive: true, force: true });
});

async function setup(args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  requests = [];
  initializeAt = [];
  const childEnv = {
    ...process.env,
    NODE_REPL_IO_HUB_URL: hub,
    SETUP_TEST_LOOPBACK: hub,
    HOME: fixture,
    USERPROFILE: fixture,
    APPDATA: fixture,
    LOCALAPPDATA: fixture,
    NODE_REPL_IO_STATE_DIR: undefined,
    XDG_STATE_HOME: fixture,
    ...env,
  };
  try {
    const result = await run(
      process.execPath,
      [
        '--import',
        pathToFileURL(hook).href,
        path.join(checkout, 'scripts/setup.mjs'),
        ...args,
      ],
      { cwd: outside, env: childEnv, timeout: 12_000, windowsHide: true },
    );
    return { status: 0, ...result };
  } catch (error) {
    const failure = error as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
    };
    return {
      status: failure.code,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

function jsonConfig(stdout: string): unknown {
  const blocks = [...stdout.matchAll(/^\{\r?\n[\s\S]*?^\}$/gm)];
  expect(blocks).toHaveLength(1);
  return JSON.parse(blocks[0]![0]);
}

function localEntry(root?: string) {
  return {
    command: process.execPath,
    args: [entry],
    cwd: checkout,
    env: {
      NODE_REPL_IO_BYTE_PATH: 'rust',
      ...(developmentRoot === null
        ? {}
        : { NATIVE_IO_DEVELOPMENT_ROOT: developmentRoot }),
      ...(root === undefined ? {} : { NODE_REPL_IO_STATE_DIR: root }),
    },
  };
}

describe('setup refuses bad flags before doing any work', () => {
  it.each([
    [['--client', 'nope'], 'unknown client'],
    [['--client', 'crush', '--hub', 'not-a-url'], '--hub needs an http(s) URL'],
    [['--client', 'crush', '--hub'], '--hub needs a URL value'],
    [['--client'], '--client needs a client name'],
    [
      ['--client', 'crush', '--local', '--hub', 'http://127.0.0.1:8790'],
      'Pass one',
    ],
  ])('refuses invalid arguments %j', async (args, message) => {
    const result = await setup(args);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout).not.toContain('checking prerequisites');
  });
});

describe('setup emits one registration with its verification state', () => {
  it('selects the serving hub with no client flag', async () => {
    replies = 'ok';
    const result = await setup();
    expect(result.status, result.stderr).toBe(0);
    expect(jsonConfig(result.stdout)).toEqual({
      mcpServers: { 'node-repl': { type: 'http', url: hub + route } },
    });
    expect(requests).toEqual([`POST ${route}`, `DELETE ${route}`]);
  });

  it('normalizes a full route from the environment and verifies SSE initialize', async () => {
    replies = 'sse';
    const result = await setup([], { NODE_REPL_IO_HUB_URL: hub + route });
    expect(result.status, result.stderr).toBe(0);
    expect(jsonConfig(result.stdout)).toEqual({
      mcpServers: { 'node-repl': { type: 'http', url: hub + route } },
    });
    expect(requests).toEqual([`POST ${route}`, `DELETE ${route}`]);
  });

  it('normalizes an explicit full route and emits the requested client format', async () => {
    replies = 'ok';
    const result = await setup(['--client', 'crush', '--hub', hub + route]);
    expect(result.status, result.stderr).toBe(0);
    expect(jsonConfig(result.stdout)).toEqual({
      mcp: { 'node-repl': { type: 'http', url: hub + route } },
    });
    expect(requests).toEqual([`POST ${route}`, `DELETE ${route}`]);
  });

  it('keeps the generic forced-local state separate beside a verified hub', async () => {
    replies = 'ok';
    const result = await setup(['--local']);
    expect(result.status, result.stderr).toBe(0);
    expect(jsonConfig(result.stdout)).toEqual({
      mcpServers: { 'node-repl': localEntry(`${defaultRoot}-local`) },
    });
  });

  it.each(['error', 'other', 'redirect'] as const)(
    'keeps the configured hub when it answers with %s without verifying it',
    async (reply) => {
      replies = reply;
      const result = await setup();
      expect(result.status, result.stderr).toBe(0);
      expect(jsonConfig(result.stdout)).toEqual({
        mcpServers: { 'node-repl': { type: 'http', url: hub + route } },
      });
      expect(result.stdout).toContain(
        `configuration (unverified hub at ${hub + route}, from NODE_REPL_IO_HUB_URL)`,
      );
      expect(result.stderr).toContain(
        `The node-repl hub did not answer with a valid initialize reply. Check it with npm run doctor -- --route ${hub + route}`,
      );
      expect(requests).not.toContain('POST /redirect-target');
    },
  );

  it('prints an explicitly requested unavailable hub after two spaced probes', async () => {
    replies = 'disconnect';
    const result = await setup(['--client', 'crush', '--hub', hub]);
    expect(result.status, result.stderr).toBe(0);
    expect(jsonConfig(result.stdout)).toEqual({
      mcp: { 'node-repl': { type: 'http', url: hub + route } },
    });
    expect(result.stdout).toContain(
      `configuration (unverified hub at ${hub + route})`,
    );
    expect(result.stderr).toContain(`npm run doctor -- --route ${hub + route}`);
    expect(initializeAt).toHaveLength(2);
    expect(initializeAt[1]! - initializeAt[0]!).toBeGreaterThanOrEqual(200);

    const command = result.stderr.match(
      /Check it with (npm run doctor -- --route [^\r\n]+)/,
    )?.[1];
    expect(command).toBe(`npm run doctor -- --route ${hub + route}`);
    doctorMethods = [];
    const checked = await run(command!, {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: fixture,
        USERPROFILE: fixture,
        APPDATA: fixture,
        LOCALAPPDATA: fixture,
        NODE_REPL_IO_STATE_DIR: path.join(fixture, 'doctor-observation'),
        NODE_REPL_HUB_SERVERS: '',
      },
      shell: true,
      windowsHide: true,
      timeout: 35_000,
    }).catch((error: { code?: number; stdout?: string; stderr?: string }) => {
      if (error.code !== 1) throw error;
      return error;
    });
    expect(checked.stdout, checked.stderr).toMatch(/route proof\s+verified/);
    expect(checked.stdout).toContain(hub + route);
    expect(doctorMethods).toContain('tools/list');
  }, 45_000);

  it('labels a named hub verified if the second initialize succeeds', async () => {
    replies = 'recover';
    const result = await setup(['--hub', hub]);
    expect(result.status, result.stderr).toBe(0);
    expect(jsonConfig(result.stdout)).toEqual({
      mcpServers: { 'node-repl': { type: 'http', url: hub + route } },
    });
    expect(result.stdout).toContain(
      `configuration (verified hub at ${hub + route})`,
    );
    expect(result.stderr).not.toContain('did not answer');
    expect(initializeAt).toHaveLength(2);
  });

  it('reports the SSE URL and environment source when verification fails', async () => {
    replies = 'error';
    const result = await setup(['--client', 'claude']);
    expect(result.status, result.stderr).toBe(0);
    const url = hub + '/servers/node-repl/sse';
    expect(jsonConfig(result.stdout)).toEqual({
      mcpServers: { 'node-repl': { type: 'sse', url } },
    });
    expect(result.stdout).toContain(
      `configuration (unverified hub at ${url}, from NODE_REPL_IO_HUB_URL)`,
    );
    expect(result.stderr).toContain(`npm run doctor -- --route ${hub + route}`);
  });

  it('honors explicit local mode even when the configured hub is down', async () => {
    replies = 'error';
    const result = await setup(['--local']);
    expect(result.status, result.stderr).toBe(0);
    expect(jsonConfig(result.stdout)).toEqual({
      mcpServers: { 'node-repl': localEntry() },
    });
    expect(result.stdout).toContain('configuration (local stdio)');
    expect(result.stderr).not.toContain('did not answer');
  });

  it('carries the same working directory and declared state through named stdio', async () => {
    replies = 'error';
    const state = path.join(fixture, 'declared-state');
    const { stdout, status, stderr } = await setup(['--client', 'qwen'], {
      NODE_REPL_IO_STATE_DIR: state,
      NODE_REPL_IO_HUB_URL: '',
      SETUP_TEST_MAP_DEFAULT: '1',
    });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain(
      'The default hub is unverified. The entry above uses local stdio.',
    );
    const expected = localEntry(state);
    const config = jsonConfig(stdout) as {
      mcpServers: { 'node-repl': typeof expected };
    };
    expect(config).toEqual({ mcpServers: { 'node-repl': expected } });
    const { command, args, cwd, env } = config.mcpServers['node-repl'];
    const launched = await run(command, args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    expect(launched.stdout.trim()).toBe(checkout);
  });

  it('prints Codex TOML with the checkout cwd and selected isolated state', async () => {
    replies = 'ok';
    const result = await setup(['--client', 'codex', '--local']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/^\{/m);
    const block = result.stdout
      .replace(/\r\n/g, '\n')
      .match(/^\[mcp_servers\.node-repl\]\n[\s\S]*?(?=\n\n[^\[])/m)?.[0];
    expect(block).toBe(`[mcp_servers.node-repl]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify([entry])}
cwd = ${JSON.stringify(checkout)}

[mcp_servers.node-repl.env]
NODE_REPL_IO_BYTE_PATH = "rust"
${developmentRoot === null ? '' : 'NATIVE_IO_DEVELOPMENT_ROOT = ' + JSON.stringify(developmentRoot) + '\n'}NODE_REPL_IO_STATE_DIR = ${JSON.stringify(`${defaultRoot}-codex`)}`);
  });

  it.each([true, false])(
    'refuses remote HTTP before install (explicit: %s)',
    async (explicit) => {
      const remote = 'http://hub.example.test:8790' + route;
      const result = await setup(explicit ? ['--hub', remote] : [], {
        NODE_REPL_IO_HUB_URL: remote,
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toMatch(/cleartext.*--allow-remote-hub/s);
      expect(result.stdout).not.toContain('checking prerequisites');
      expect(requests).toEqual([]);
    },
  );

  it('emits an expressly allowed and verified remote HTTP hub', async () => {
    replies = 'ok';
    const remote = 'http://hub.example.test:8790';
    const result = await setup(['--hub', remote, '--allow-remote-hub']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('cleartext');
    expect(jsonConfig(result.stdout)).toEqual({
      mcpServers: { 'node-repl': { type: 'http', url: remote + route } },
    });
    expect(requests).toEqual([`POST ${route}`, `DELETE ${route}`]);
  });
});

describe('packed consumer documentation', () => {
  const packageRoot = path.join(REPO_ROOT, 'packages/node-repl');
  const read = (file: string) =>
    readFileSync(path.join(packageRoot, file), 'utf8');

  it('gives the archive reader both real launch commands and a reachable source guide', () => {
    const readme = read('README.md');
    const manifest = JSON.parse(read('package.json')) as {
      bin: Record<string, string>;
    };
    expect(readme).toMatch(/npm install \.\/[^\s`]+\.tgz/);
    for (const bin of Object.keys(manifest.bin)) {
      expect(readme).toContain(`npx --no-install ${bin}`);
    }
    for (const match of readme.matchAll(/\]\(([^)]+)\)/g)) {
      expect(match[1]).toMatch(/^(https:\/\/|#)/);
    }
  });

  it('carries the upstream port and the modified output adapter into the package NOTICE', () => {
    const notice = read('NOTICE');
    expect(notice).toContain('QwenLM/open-computer-use');
    expect(notice).toContain('dd5eeb971b21f86d328b04fa573ff3b9d5a85f80');
    expect(notice).toContain('packages/node-repl/src/output-adapter.ts');
  });
});
