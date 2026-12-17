// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, afterEach, vi } from 'vitest';

import {
  cuaPayloadTarget,
  classifyCua,
  probeRoute,
  exactSentinelBlock,
  runDoctor,
  redactHomeEverywhere,
} from './doctor-lib.mjs';
import { homedir } from 'node:os';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop(), { recursive: true, force: true });
  }
});

function fixturePackage() {
  const root = mkdtempSync(path.join(tmpdir(), 'doctor-fixture-'));
  cleanups.push(root);
  mkdirSync(path.join(root, 'dist'), { recursive: true });
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ version: '9.9.9-test' }),
  );
  return root;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');

describe('install doctor', () => {
  it('proves the built broker reports default capacity for empty overrides', async () => {
    vi.stubEnv('NODE_REPL_IO_MAX_SESSIONS', '');
    vi.stubEnv('NODE_REPL_IO_DEFAULT_SESSION_IDLE_MS', '');
    try {
      const doctor = await runDoctor({ packageRoot, json: true });
      expect(doctor.proved).toBe(true);
      expect(doctor.proof.sessionPolicy).toEqual({
        maxSessions: { value: 16, source: 'default' },
        defaultIdleMs: { value: 600000, source: 'default' },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120_000);

  it('reports the stable schema keys for a tree without native artifacts', async () => {
    const root = fixturePackage();
    const doctor = await runDoctor({ packageRoot: root, json: false });
    expect(doctor.schema).toBe(3);
    expect(doctor.packageVersion).toBe('9.9.9-test');
    expect(doctor.nativePresent).toBe(false);
    expect(doctor.releaseEligibility).toMatch(
      /release-qualified|development-unqualified/,
    );
    for (const key of [
      'buildId',
      'entryMode',
      'os',
      'runtime',
      'stateRoot',
      'registered',
      'registrations',
      'reachable',
      'proved',
      'cuaPayload',
      'checksumsOk',
      'stages',
      'cua',
      'stateOwner',
    ]) {
      expect(doctor).toHaveProperty(key);
    }
    expect(doctor.os.platform).toBe(process.platform);
    expect(doctor.runtime.node).toBe(process.version);
  }, 120_000);

  it('never derives reachability from smoke check shapes (regression: checks are strings)', () => {
    // runSmoke's checks are plain strings ('binding-surface', ...), not
    // objects — the v1 doctor looked for check.addon/check.name and could
    // never find them. v2 must not consult runSmoke at all: the spawn proof
    // is strictly stronger. Pin the dependency absence.
    const source = readFileSync(path.join(here, 'doctor-lib.mjs'), 'utf8');
    expect(source).not.toMatch(/runSmoke/);
  });

  it('resolves the state root through the server owner resolver, not a copy', async () => {
    // F1: the doctor must agree with resolveExperimentalStateDirectory from
    // the built dist. This pins XDG_STATE_HOME handling indirectly: whatever
    // the server does, the doctor says — including on Linux where the v1
    // copy diverged (.local/share vs .local/state).
    const experimentalEntry = path.join(packageRoot, 'dist', 'experimental.js');
    const module = await import(experimentalEntry);
    const expected = module.resolveExperimentalStateDirectory();
    const doctor = await runDoctor({ packageRoot, json: false });
    const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
    const redactedExpected =
      home && expected.startsWith(home)
        ? '~' + expected.slice(home.length)
        : expected;
    expect(doctor.stateRoot).toBe(redactedExpected);
  }, 120_000);

  it('honours XDG_STATE_HOME exactly as the server resolver does', async () => {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      // XDG is linux-only in the resolver; the agreement test above pins the
      // shared logic on every platform.
      return;
    }
    const xdg = mkdtempSync(path.join(tmpdir(), 'doctor-xdg-'));
    cleanups.push(xdg);
    const experimentalEntry = path.join(packageRoot, 'dist', 'experimental.js');
    const module = await import(experimentalEntry);
    const resolved = module.resolveExperimentalStateDirectory(
      { XDG_STATE_HOME: xdg },
      undefined,
      'linux',
    );
    expect(resolved).toBe(path.join(xdg, 'node-repl-io'));
    expect(resolved).not.toContain('.local/share');
  });

  it('redacts the state root home prefix to tilde in the report', async () => {
    const root = fixturePackage();
    const doctor = await runDoctor({ packageRoot: root, json: false });
    if (typeof doctor.stateRoot === 'string' && doctor.stateRoot.length > 0) {
      expect(doctor.stateRoot.startsWith('/Users/')).toBe(false);
      expect(
        /^~[\\/]/.test(doctor.stateRoot) ||
          !doctor.stateRoot.includes(homedir()),
      ).toBe(true);
    }
  }, 120_000);

  it('redacts every Windows home spelling in stderr text', () => {
    const home = homedir();
    const forward = home.replace(/\\/g, '/');
    const jsonEscaped = home.replace(/\\/g, '\\\\');
    const swappedDrive = home.replace(/^[A-Za-z]/, (c) =>
      c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase(),
    );
    for (const variant of [home, forward, jsonEscaped, swappedDrive]) {
      const noisy = `prefix ${variant}\\node-repl-io middle ${variant}/tail`;
      const redacted = redactHomeEverywhere(noisy);
      expect(redacted).not.toContain(variant);
      expect(redacted).toContain('~');
    }
  });

  it('uses the standard entry mode when only dist/index.js exists', async () => {
    const root = fixturePackage();
    writeFileSync(path.join(root, 'dist', 'index.js'), '// entry\n');
    const doctor = await runDoctor({ packageRoot: root, json: false });
    expect(doctor.entryMode).toBe('standard');
  }, 120_000);

  it('proves the real built tree through the cold-agent path, zero skips', async () => {
    // F3/F4: the one real spawn proof. Reachable means initialize+tools/list
    // answered; proved means session-less js 1+1 returns exactly 2 against a
    // throwaway state root; the CUA story comes from io_capabilities.
    const doctor = await runDoctor({ packageRoot, json: false });
    expect(doctor.reachable).toBe(true);
    expect(doctor.proof?.toolsListed).toBeGreaterThan(0);
    expect(doctor.proved).toBe(true);
    expect(doctor.proof?.jsResult).toBe(2);
    expect(doctor.proof?.throwawayState).toBe(true);
    expect(doctor.proof?.tempLeft ?? null).toBeNull();
    expect(doctor.ok).toBe(true);
    // The cold path is proved by its own output block, and CUA is a
    // three-way report rather than one string.
    expect(doctor.stages.local.status).toBe('proved');
    expect(doctor.stages.local.cell).toMatchObject({
      expectedBlock: 's5p2',
      exactBlock: true,
      envelopeOk: true,
      terminal: 'succeeded',
    });
    expect(doctor.cua.state).toMatch(
      /^(missing|unverified|permission|integrity|available)$/,
    );
    expect(Array.isArray(doctor.cuaPayload.details)).toBe(true);
    // The real state root stays untouched: the proof ran in os.tmpdir().
    expect(doctor.reason).toBeNull();
  }, 180_000);
});

describe('doctor stages: registration, local proof and route are separate facts', () => {
  it('reports three named stages, each with its own scope and the build it observed', async () => {
    const doctor = await runDoctor({ packageRoot, json: false });
    expect(doctor.stages).toBeTruthy();
    expect(doctor.stages.registration).toMatchObject({
      scope: expect.any(Array),
    });
    expect(doctor.stages.local).toMatchObject({
      scope: expect.stringContaining('stdio'),
      entry: 'experimental.js',
    });
    expect(['proved', 'reachable', 'unreachable']).toContain(
      doctor.stages.local.status,
    );
    // The local proof observed the build the server itself reports.
    expect(doctor.stages.local.build).toBe(doctor.buildId);
    // No route was given, so no route fact exists: it is unverified, never
    // assumed from the registration scan.
    expect(doctor.stages.route.status).toBe('unverified');
    expect(doctor.stages.route.scope).toMatch(/no route/i);
    expect(doctor.stages.route.build).toBeNull();
  }, 180_000);

  it('keeps a broken registration beside a working local binary: the stages disagree without lying', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'doctor-broken-home-'));
    cleanups.push(home);
    // A client config whose shape is right but whose content is unreadable.
    writeFileSync(path.join(home, '.claude.json'), '{ "mcpServers": {');
    const doctor = await runDoctor({
      packageRoot,
      json: false,
      home,
      skipProof: true,
    });
    // A config that cannot be read is 'broken', not 'none': the two are
    // different facts and only one of them is healthy.
    expect(doctor.stages.registration.status).toBe('broken');
    expect(doctor.stages.registration.unreadable).toContain('claude');
    expect(doctor.registered).toBe(false);
    expect(doctor.ok).toBe(false);
    // The local stage is not derived from the registration scan.
    expect(doctor.stages.local.status).toBe('skipped');
  }, 60_000);

  it('requires the exact output block, not the marker anywhere in the reply', () => {
    const footer = {
      type: 'text',
      text: 'JavaScript succeeded. Execution: e; session: s; generation: 1.',
    };
    const exact = {
      content: [{ type: 'text', text: 's5p2' }, footer],
    };
    const leakyFailure = {
      isError: true,
      content: [
        { type: 'text', text: 'SESSION_UNKNOWN: expected s5p2 in the cell' },
      ],
      structuredContent: { ok: false },
    };
    expect(exactSentinelBlock(exact, 's5p2')).toBe(true);
    expect(exactSentinelBlock(leakyFailure, 's5p2')).toBe(false);
    expect(
      exactSentinelBlock(
        { content: [{ type: 'text', text: ' s5p2' }] },
        's5p2',
      ),
    ).toBe(false);
  });
});

describe('doctor CUA payload: three outcomes, never a boolean', () => {
  it('classifies missing, unverified, permission and available separately', () => {
    expect(
      classifyCua({ payload: 'missing', permission: 'not-required' }),
    ).toBe('missing');
    expect(
      classifyCua({ payload: 'unverified', permission: 'not-required' }),
    ).toBe('unverified');
    expect(classifyCua({ payload: 'ready', permission: 'denied' })).toBe(
      'permission',
    );
    expect(classifyCua({ payload: 'ready', permission: 'unknown' })).toBe(
      'permission',
    );
    expect(classifyCua({ payload: 'ready', permission: 'not-required' })).toBe(
      'available',
    );
  });

  it('reports the three-way state in the live report', async () => {
    const doctor = await runDoctor({ packageRoot, json: false });
    expect(['missing', 'unverified', 'permission', 'available']).toContain(
      doctor.cua.state,
    );
    expect(['missing', 'unverified', 'ready']).toContain(doctor.cua.payload);
    expect([
      'granted',
      'denied',
      'unknown',
      'not-required',
      'unobserved',
    ]).toContain(doctor.cua.permission);
    // Verified is the pin module's word for every digest matching, so it can
    // only appear on a present payload, and an integrity failure never
    // reports one.
    if (doctor.cua.verified) expect(doctor.cua.payload).toBe('ready');
    if (doctor.cua.payload === 'integrity')
      expect(doctor.cua.verified).toBe(false);
  }, 180_000);

  it('reports Windows state ownership as unobserved, never as none', async () => {
    const state = mkdtempSync(path.join(tmpdir(), 'doctor-owner-'));
    cleanups.push(state);
    vi.stubEnv('NODE_REPL_IO_STATE_DIR', state);
    let doctor;
    try {
      doctor = await runDoctor({ packageRoot, json: false, skipProof: true });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(doctor.stateOwner.status).toBe(
      process.platform === 'win32' ? 'unobserved' : 'observed',
    );
    if (process.platform === 'win32') {
      expect(doctor.stateOwner.status).toBe('unobserved');
      expect(doctor.stateOwner.value).toBeNull();
      expect(doctor.stateOwner.reason).toMatch(/read-only|ownership/);
    }
  }, 180_000);
});

describe('a broken registration is never ok, even when the proof is skipped', () => {
  it('reports the registration stage as broken and makes ok false', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'doctor-broken-ok-'));
    cleanups.push(home);
    writeFileSync(path.join(home, '.claude.json'), '{ "mcpServers": {');
    const doctor = await runDoctor({
      packageRoot,
      json: false,
      home,
      skipProof: true,
    });
    expect(doctor.stages.registration.status).toBe('broken');
    expect(doctor.stages.registration.unreadable).toContain('claude');
    expect(doctor.ok).toBe(false);
    expect(doctor.reason).toMatch(/registration/i);
  }, 60_000);

  it('keeps a readable entry and still flags the broken file beside it', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'doctor-mixed-'));
    cleanups.push(home);
    writeFileSync(path.join(home, '.claude.json'), '{ "mcpServers": {');
    mkdirSync(path.join(home, '.cursor'), { recursive: true });
    writeFileSync(
      path.join(home, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: { 'node-repl': { command: 'node', args: ['x.js'] } },
      }),
    );
    const doctor = await runDoctor({
      packageRoot,
      json: false,
      home,
      skipProof: true,
    });
    expect(doctor.stages.registration.status).toBe('broken');
    expect(doctor.registrations.map((entry) => entry.client)).toContain(
      'cursor',
    );
    expect(doctor.ok).toBe(false);
  }, 60_000);

  it('reports restart-held capacity from a live route without opening a session', async () => {
    const { createServer } = await import('node:http');
    const calls = [];
    let capacity = { held: 2, missingProof: 1 };
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        const { id, method, params } = JSON.parse(body);
        calls.push([method, params?.name]);
        const result =
          method === 'initialize'
            ? { serverInfo: { name: 'node-repl', version: '1' } }
            : method === 'tools/list'
              ? { tools: [{ name: 'io_capabilities' }] }
              : {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        restartSessionCapacity: capacity,
                      }),
                    },
                  ],
                };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/mcp`;
    try {
      expect(await probeRoute(url)).toMatchObject({
        status: 'verified',
        restartSessionCapacity: {
          held: 2,
          missingProof: 1,
          nextStep: expect.stringMatching(
            /npm run recover-slots -- --backup <copy> --hub-port <port>.*SETUP\.md#recover-slots-after-a-broker-restart/,
          ),
        },
      });
      expect(calls).toEqual([
        ['initialize', undefined],
        ['tools/list', undefined],
        ['tools/call', 'io_capabilities'],
      ]);
      capacity = { held: 0, missingProof: 1 };
      expect(await probeRoute(url)).toMatchObject({
        status: 'verified',
        restartSessionCapacity: null,
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('negotiates an MCP session before reading live occupancy from a stateful route', async () => {
    const { createServer } = await import('node:http');
    const { randomUUID } = await import('node:crypto');
    const { McpServer } = await import(
      '@modelcontextprotocol/sdk/server/mcp.js'
    );
    const { StreamableHTTPServerTransport } = await import(
      '@modelcontextprotocol/sdk/server/streamableHttp.js'
    );
    const { z } = await import('zod');
    const values = [2, 3, 4];
    const observed = [];
    const transports = new Map();
    const server = createServer((req, res) => {
      void (async () => {
        let transport = transports.get(req.headers['mcp-session-id']);
        if (transport === undefined) {
          if (req.headers['mcp-session-id'] !== undefined) {
            res.writeHead(404).end();
            return;
          }
          const target = new McpServer({
            name: 'node-repl',
            version: '0.29.1',
          });
          target.registerTool(
            'io_capabilities',
            { inputSchema: z.object({}) },
            async () => {
              const used = values[observed.length];
              observed.push(used);
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      sessionCapacity: { used, limit: 4 },
                      sessionPolicy: {
                        maxSessions: { value: 4, source: 'environment' },
                        defaultIdleMs: { value: 600000, source: 'default' },
                      },
                    }),
                  },
                ],
              };
            },
          );
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: randomUUID,
            enableJsonResponse: true,
            onsessioninitialized: (id) => transports.set(id, transport),
          });
          await target.connect(transport);
        }
        await transport.handleRequest(req, res);
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/mcp`;
    try {
      for (const [index, status] of ['OK', 'MARGINAL', 'REVIEW'].entries()) {
        const route = await probeRoute(url);
        expect(route).toMatchObject({
          status: 'verified',
          sessionCapacity: { used: values[index], limit: 4, status },
          sessionPolicy: { maxSessions: { value: 4, source: 'environment' } },
        });
        if (status === 'OK') {
          expect(route.sessionCapacity).not.toHaveProperty('nextStep');
        } else {
          expect(route.sessionCapacity.nextStep).toContain(
            'session_list with allClients: true',
          );
          expect(route.sessionCapacity.nextStep).toContain(
            'NODE_REPL_IO_MAX_SESSIONS (maximum 32)',
          );
        }
      }
      expect(observed).toEqual(values);
    } finally {
      for (const transport of transports.values()) await transport.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('makes a failed route actionable and requires the exact server name', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { serverInfo: { name: 'another-node-repl', version: '1' } },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetch);
    try {
      expect(await probeRoute('http://127.0.0.1:1/mcp')).toMatchObject({
        status: 'failed',
        reason: expect.stringContaining(
          'answered as a different server: "another-node-repl"',
        ),
        nextStep: expect.stringMatching(
          /point --route at the node-repl MCP endpoint.+\/servers\/node-repl\/mcp.+reload MCP in your client/i,
        ),
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prints one sentence separator when a route failure reason ends in a period', () => {
    const root = fixturePackage();
    const doctorUrl = new URL('./doctor-lib.mjs', import.meta.url).href;
    const script = `
      import { runDoctor } from ${JSON.stringify(doctorUrl)};
      globalThis.fetch = async () => {
        throw new Error('The route did not answer.');
      };
      await runDoctor({
        packageRoot: process.argv[1], home: process.argv[1], skipProof: true,
        routeUrl: 'http://127.0.0.1:1/mcp',
      });
    `;
    const output = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', script, root],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
    );
    const route = output
      .split(/\r?\n/)
      .find((line) => line.startsWith('route proof'));
    expect(route).toContain('The route did not answer. Check');
    expect(route).not.toContain('..');
  });

  it('never stamps the local build onto a route it did not read a build from', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        const parsed = JSON.parse(body);
        const result =
          parsed.method === 'initialize'
            ? { serverInfo: { name: 'node-repl', version: '1' } }
            : { tools: [{ name: 'js' }] };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const route = await probeRoute(
        `http://127.0.0.1:${port}/servers/node-repl/mcp`,
      );
      expect(route.status).toBe('verified');
      // The route answered, but it never reported a build, so none is claimed.
      expect(route.build).toBeNull();
      const doctor = await runDoctor({
        packageRoot,
        json: false,
        skipProof: true,
        routeUrl: `http://127.0.0.1:${port}/servers/node-repl/mcp`,
      });
      expect(doctor.stages.route.status).toBe('verified');
      expect(doctor.stages.route.build).toBeNull();
      // The local build is not borrowed for a fact the route never reported.
      expect(doctor.stages.local.build).toBeNull();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 30_000);
});

describe("the doctor's ok is one rule, and the CUA target is this host's", () => {
  it('is not ok when a working binary sits beside a corrupt client config', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'doctor-goodbin-'));
    cleanups.push(home);
    writeFileSync(path.join(home, '.claude.json'), '{ "mcpServers": {');
    const doctor = await runDoctor({ packageRoot, json: false, home });
    expect(doctor.proved).toBe(true);
    expect(doctor.stages.registration.status).toBe('broken');
    expect(doctor.ok).toBe(false);
    expect(doctor.reason).toMatch(/registration-broken/);
  }, 180_000);

  it('is not ok when the proof was skipped, because no proof passed', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'doctor-skip-'));
    cleanups.push(home);
    const doctor = await runDoctor({
      packageRoot,
      json: false,
      home,
      skipProof: true,
    });
    expect(doctor.proved).toBe(false);
    expect(doctor.ok).toBe(false);
  }, 60_000);

  it('reports the CUA target for this platform and architecture', async () => {
    const doctor = await runDoctor({
      packageRoot,
      json: false,
      skipProof: true,
    });
    // The cache key is the platform-and-architecture fact; the pin module's
    // target carries the SDK's own file names, so the key is what is compared.
    expect(doctor.cua.target?.cacheKey).toBe(
      cuaPayloadTarget(process.platform, process.arch)?.cacheKey,
    );
    expect(doctor.cua.target?.library).toBe(
      cuaPayloadTarget(process.platform, process.arch)?.library,
    );
  }, 60_000);
});
