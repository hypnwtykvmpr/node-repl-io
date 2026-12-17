// SPDX-License-Identifier: Apache-2.0

/**
 * Install doctor for the standalone Node REPL. Runs inside an installed or
 * built package tree and reports one stable object. Every fact comes from
 * the owner of that fact: the state root from the server's own resolver in
 * dist/experimental.js, the registered stage from the client and hub config
 * files that actually carry entries, the reachable/proved stages from a real
 * spawned server over stdio driven through a throwaway state root, and the
 * CUA payload story from that server's own io_capabilities answer.
 *
 * Stage meanings:
 *   registered — a node-repl entry exists in a known client config (or the
 *     one named by --client) or in a hub servers.json
 *   reachable  — the built server answers initialize + tools/list over stdio
 *   proved     — the cold-agent path works: js {code:"1+1"} with no session
 *     returns 2, against a throwaway NODE_REPL_IO_STATE_DIR that is removed
 *     afterwards; the real state root is never touched
 *
 * Read-only with respect to installation state: nothing is installed, moved
 * or deleted outside the doctor's own throwaway directories.
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

import { readManifest, sha256File } from './io-artifacts.mjs';

const RELEASE_QUALIFIED = new Set(['win32-x64', 'darwin-arm64']);

function redactHome(value) {
  if (typeof value !== 'string') {
    return value;
  }
  const home = os.homedir();
  if (home && value.startsWith(home)) {
    return '~' + value.slice(home.length);
  }
  return value;
}

export function redactHomeEverywhere(text) {
  if (typeof text !== 'string') {
    return text;
  }
  const home = os.homedir();
  if (!home) {
    return text;
  }
  // stderr prints the home root in every spelling the toolchain produces:
  // backslash (C:\Users\x), forward-slash (C:/Users/x) and JSON-escaped
  // (C:\\Users\\x), with the drive letter in either case. Every variant is
  // replaced case-insensitively.
  const variants = new Set([
    home,
    home.replace(/\\/g, '/'),
    home.replace(/\\/g, '\\\\'),
  ]);
  let out = text;
  for (const variant of variants) {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), '~');
  }
  return out;
}

function homeJoin(...parts) {
  return path.join(os.homedir(), ...parts);
}

/**
 * Well-known client config locations and the shape a node-repl entry takes
 * in each. Values are only ever reported redacted; contents are never
 * copied into the report.
 */
function clientConfigCandidates(platform, home = os.homedir()) {
  const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
  const macAppSupport = path.join(home, 'Library', 'Application Support');
  const xdg = process.env.XDG_CONFIG_HOME ?? path.join(home, '.config');
  const vscodeUser =
    platform === 'win32'
      ? path.join(appData, 'Code', 'User', 'mcp.json')
      : platform === 'darwin'
        ? path.join(macAppSupport, 'Code', 'User', 'mcp.json')
        : path.join(xdg, 'Code', 'User', 'mcp.json');
  return [
    {
      client: 'claude',
      file: path.join(home, '.claude.json'),
      kind: 'json',
      pointer: ['mcpServers', 'node-repl'],
    },
    {
      client: 'cursor',
      file: path.join(home, '.cursor', 'mcp.json'),
      kind: 'json',
      pointer: ['mcpServers', 'node-repl'],
    },
    {
      client: 'codex',
      file: path.join(home, '.codex', 'config.toml'),
      kind: 'toml-section',
      pointer: ['mcp_servers.node-repl'],
    },
    {
      client: 'qwen',
      file: path.join(home, '.qwen', 'settings.json'),
      kind: 'json',
      pointer: ['mcpServers', 'node-repl'],
    },
    {
      client: 'crush',
      file: path.join(xdg, 'crush', 'crush.json'),
      kind: 'json',
      pointer: ['mcp', 'node-repl'],
    },
    {
      client: 'opencode',
      file: path.join(xdg, 'opencode', 'opencode.json'),
      kind: 'json',
      pointer: ['mcp', 'servers', 'node-repl'],
    },
    {
      client: 'vscode',
      file: vscodeUser,
      kind: 'json',
      pointer: ['servers', 'node-repl'],
    },
  ];
}

/**
 * One client config, read once. A file that cannot be parsed is reported as
 * broken -- it is not the same fact as a readable file with no entry, and a
 * doctor that conflates them says "no registration" about a corrupt config.
 */
function readJsonEntry(file, pointer) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return {
      state: 'broken',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  let node = data;
  for (const key of pointer) {
    node = node?.[key];
  }
  if (node && typeof node === 'object') {
    return {
      state: 'entry',
      transport:
        typeof node.url === 'string' || typeof node.httpUrl === 'string'
          ? 'url'
          : typeof node.command === 'string'
            ? 'stdio'
            : 'unknown',
    };
  }
  return { state: 'absent' };
}

/**
 * Read-only registration scan.
 *
 * The scan is one fact and says only what it saw: which config files were
 * examined, which of them carry a node-repl entry, and which of them exist but
 * could not be read. A file that cannot be read is never evidence of
 * registration, and it is never silently treated as absent either.
 */
export function scanRegistrations(
  platform,
  onlyClient,
  { home = os.homedir(), hubServers = process.env.NODE_REPL_HUB_SERVERS } = {},
) {
  const findings = [];
  const examined = [];
  const unreadable = [];
  for (const candidate of clientConfigCandidates(platform, home)) {
    if (onlyClient && candidate.client !== onlyClient) {
      continue;
    }
    examined.push(redactHome(candidate.file));
    if (!existsSync(candidate.file)) {
      continue;
    }
    let found = null;
    if (candidate.kind === 'json') {
      const read = readJsonEntry(candidate.file, candidate.pointer);
      if (read.state === 'broken') {
        unreadable.push(candidate.client);
      } else if (read.state === 'entry') {
        found = { transport: read.transport };
      }
    } else if (candidate.kind === 'toml-section') {
      try {
        const text = readFileSync(candidate.file, 'utf8');
        if (/^\s*\[mcp_servers\.node-repl\]\s*$/m.test(text)) {
          found = { transport: /url\s*=/.test(text) ? 'url' : 'stdio' };
        }
      } catch {
        unreadable.push(candidate.client);
      }
    }
    if (found) {
      findings.push({
        client: candidate.client,
        file: redactHome(candidate.file),
        transport: found.transport,
      });
    }
  }
  // Hub registration: the hub is a deployment, not part of this package, so
  // the doctor only reads a servers.json the operator points at, through the
  // input SETUP documents (NODE_REPL_HUB_SERVERS or --hub-servers).
  if (hubServers) {
    examined.push(redactHome(hubServers));
    if (existsSync(hubServers)) {
      try {
        const data = JSON.parse(readFileSync(hubServers, 'utf8'));
        const servers = data?.servers ?? data;
        if (servers && typeof servers === 'object' && 'node-repl' in servers) {
          findings.push({
            client: 'hub',
            file: redactHome(hubServers),
            transport: 'hub',
          });
        }
      } catch {
        unreadable.push('hub');
      }
    }
  }
  return { entries: findings, examined, unreadable };
}

function textOfResult(reply) {
  const parts = [];
  const content = reply?.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
  }
  return parts.join('\n');
}

/**
 * True only when a text block is exactly the sentinel.
 *
 * A reply that merely mentions the sentinel -- an error quoting the expected
 * output, a footer, the envelope JSON -- proves nothing about the cold path.
 * A trailing newline from console.log is the only tolerated difference.
 */
export function exactSentinelBlock(reply, sentinel) {
  const content = reply?.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (item) =>
      item?.type === 'text' &&
      typeof item.text === 'string' &&
      (item.text === sentinel || item.text === `${sentinel}\n`),
  );
}

const CUA_LIBRARY = {
  darwin: 'libcua_driver_sdk.dylib',
  linux: 'libcua_driver_sdk.so',
  win32: 'cua_driver_sdk.dll',
};

/** The SDK's own target table, by cacheKey, without importing the SDK. */
export function cuaPayloadTarget(
  platform = process.platform,
  arch = process.arch,
) {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return {
      cacheKey: 'darwin-universal',
      library: CUA_LIBRARY.darwin,
      runtime: 'cua_driver_node_runtime.node',
    };
  }
  if (
    (platform === 'linux' || platform === 'win32') &&
    (arch === 'arm64' || arch === 'x64')
  ) {
    return {
      cacheKey: `${platform === 'win32' ? 'windows' : platform}-${
        arch === 'arm64' ? 'arm64' : 'x86_64'
      }`,
      library: CUA_LIBRARY[platform],
      runtime: 'cua_driver_node_runtime.node',
    };
  }
  return null;
}

/**
 * The four CUA answers QA-05 asks for, kept apart.
 *
 * missing      no payload resolves at all
 * unverified   a payload is present but no pinned digest confirms it
 * permission   the payload cannot be read (EACCES/EPERM)
 * integrity    a pinned digest was compared and did not match: the payload on
 *              disk is not the one that was qualified, which is a failure
 * available    verified, and no host permission blocks it
 */
export function classifyCua({ payload, permission }) {
  if (payload === 'missing') {
    return 'missing';
  }
  if (payload === 'integrity') {
    return 'integrity';
  }
  if (payload === 'unverified') {
    return 'unverified';
  }
  // 'unknown' is not a grant: a probe that could not answer may not be read as
  // permission to drive the desktop, so it reports with the permission outcome.
  if (permission === 'denied' || permission === 'unknown') {
    return 'permission';
  }
  if (payload === 'ready') {
    return 'available';
  }
  return 'unverified';
}

function readSdkVersion(sdkRoot) {
  try {
    return (
      JSON.parse(readFileSync(path.join(sdkRoot, 'package.json'), 'utf8'))
        .version ?? null
    );
  } catch {
    return null;
  }
}

/** Cursor's F2 pin module, when the tree ships it. Never fatal. */
async function loadCuaPin(packageRoot) {
  // The module is part of the build. A tree without it is broken, and the
  // caller reports that rather than guessing at digests.
  const file = path.join(packageRoot, 'dist', 'cua-payload-pin.js');
  return await import(pathToFileURL(file).href);
}

/**
 * Map a pin verdict onto the doctor's two facts. A digest mismatch is an
 * integrity failure, never "present but unverified".
 */
export function cuaFromVerdict(verdict) {
  const outcome = verdict?.outcome;
  if (outcome === 'verified') {
    return {
      payload: 'ready',
      verified: true,
      detail: verdict.detail ?? 'every pinned digest matched',
    };
  }
  if (outcome === 'missing') {
    return {
      payload: 'missing',
      verified: false,
      detail: verdict.detail ?? 'a pinned payload file is absent',
    };
  }
  if (outcome === 'unreadable') {
    return {
      payload: 'ready',
      verified: false,
      permission: 'denied',
      detail: `the payload cannot be read (${verdict.detail ?? 'EACCES'})`,
    };
  }
  if (outcome === 'mismatch') {
    return {
      payload: 'integrity',
      verified: false,
      detail: `a pinned digest did not match: ${
        verdict.detail ?? 'the payload on disk is not the qualified one'
      }`,
    };
  }
  return {
    payload: 'unverified',
    verified: false,
    detail: `no pin applies (${verdict?.detail ?? 'unpinned'}), so the payload is unverified`,
  };
}

async function probeCua(packageRoot) {
  const sdkRoot = path.join(
    packageRoot,
    'node_modules',
    '@qwen-code',
    'cua-sdk',
  );
  let installed;
  try {
    installed = JSON.parse(
      readFileSync(path.join(sdkRoot, 'package.json'), 'utf8'),
    ).version;
  } catch {
    installed = undefined;
  }
  try {
    const pin = await loadCuaPin(packageRoot);
    const located = pin.locateCuaPayload({
      ...(installed === undefined ? {} : { sdkVersion: installed }),
      sdkPackageRoot: sdkRoot,
    });
    const verdict = await pin.verifyCuaPayload({
      directory: located === null ? null : located.directory,
      ...(installed === undefined ? {} : { sdkVersion: installed }),
    });
    return {
      ...cuaFromVerdict(verdict),
      directory: located === null ? null : located.directory,
      target: pin.cuaPayloadTarget(process.platform, process.arch),
      source: located === null ? null : located.source,
    };
  } catch (error) {
    return {
      payload: 'unverified',
      verified: false,
      directory: null,
      target: null,
      source: null,
      detail: `the CUA pin module could not be read from this build (${
        error instanceof Error ? error.message : String(error)
      }), so no pinned digest was compared`,
    };
  }
}

async function probePermissions(packageRoot, platform = process.platform) {
  if (platform !== 'darwin') {
    return {
      status: 'not-required',
      detail: 'this platform asks for no host grant before the driver runs',
    };
  }
  const file = path.join(packageRoot, 'dist', 'io', 'macos-permissions.js');
  if (!existsSync(file)) {
    return {
      status: 'unobserved',
      detail:
        'the permission probe module is not in this tree, so no grant was read',
    };
  }
  try {
    const module = await import(pathToFileURL(file).href);
    const report = module.probeMacosPermissions();
    const states = [report?.accessibility, report?.screenRecording];
    const denied = states.includes('denied');
    const unknown = states.includes('unknown') || states.includes(undefined);
    return {
      status: denied ? 'denied' : unknown ? 'unknown' : 'granted',
      detail: [report?.accessibilityDetail, report?.screenRecordingDetail]
        .filter((value) => typeof value === 'string')
        .join(' '),
    };
  } catch (error) {
    return {
      status: 'unobserved',
      detail: `the permission probe did not answer: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

/**
 * Optional route proof: initialize and tools/list against a hub route.
 * A route that answers for something other than node-repl is failed, not
 * verified, and a route the doctor never touched stays unverified.
 */
function inspectSessionCapacity(value) {
  if (
    !Number.isSafeInteger(value?.used) ||
    value.used < 0 ||
    !Number.isSafeInteger(value.limit) ||
    value.limit < 0
  )
    return null;
  const status =
    value.used >= value.limit
      ? 'REVIEW'
      : value.used * 4 >= value.limit * 3
        ? 'MARGINAL'
        : 'OK';
  return {
    used: value.used,
    limit: value.limit,
    status,
    ...(status === 'OK'
      ? {}
      : {
          nextStep:
            'Close idle sessions. An operator can find their handles in session_list with allClients: true. If you need more slots, raise NODE_REPL_IO_MAX_SESSIONS (maximum 32).',
        }),
  };
}

function inspectSessionPolicy(value) {
  const max = value?.maxSessions;
  const idle = value?.defaultIdleMs;
  const sources = ['default', 'environment', 'option'];
  if (
    !Number.isSafeInteger(max?.value) ||
    max.value < 0 ||
    !sources.includes(max.source) ||
    !Number.isSafeInteger(idle?.value) ||
    idle.value < 0 ||
    !sources.includes(idle.source)
  )
    return null;
  return {
    maxSessions: { value: max.value, source: max.source },
    defaultIdleMs: { value: idle.value, source: idle.source },
  };
}

export async function probeRoute(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000;
  const scope = `initialize + tools/list over HTTP at ${redactHome(url)}`;
  if (typeof url !== 'string' || url.length === 0) {
    return {
      status: 'unverified',
      build: null,
      scope: 'no route given',
      reason: null,
    };
  }
  const failed = (
    reason,
    nextStep = 'Check the MCP route in your hub settings. Once the route verifies, reload MCP in your client.',
  ) => ({ status: 'failed', build: null, scope, reason, nextStep });
  let sessionId;
  let protocolVersion;
  const post = async (payload) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const reply = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }),
          ...(protocolVersion === undefined
            ? {}
            : { 'mcp-protocol-version': protocolVersion }),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (payload.method === 'initialize')
        sessionId = reply.headers.get('mcp-session-id') ?? undefined;
      const text = await reply.text();
      if (reply.status === 202 && !('id' in payload)) return null;
      const eventLine = text
        .split(/\r?\n/)
        .find((line) => line.startsWith('data: '));
      return JSON.parse(eventLine === undefined ? text : eventLine.slice(6));
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const hello = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'node-repl-doctor', version: '0.0.0' },
      },
    });
    const name = hello?.result?.serverInfo?.name;
    if (name !== 'node-repl') {
      return failed(
        typeof name === 'string' && name.length > 0
          ? `The route answered as a different server: ${JSON.stringify(name)}. Expected "node-repl".`
          : 'The route did not report a server name.',
        'Point --route at the node-repl MCP endpoint (usually /servers/node-repl/mcp on a hub), then reload MCP in your client once the route verifies.',
      );
    }
    protocolVersion = hello?.result?.protocolVersion;
    if (sessionId !== undefined)
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const listed = await post({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const tools = listed?.result?.tools;
    if (!Array.isArray(tools)) {
      return failed('the route answered initialize but not tools/list');
    }
    let restartSessionCapacity = null;
    let sessionPolicy = null;
    let sessionCapacity = null;
    if (tools.some((tool) => tool?.name === 'io_capabilities')) {
      // A health read must remain separate from proof that the route answered.
      try {
        const reply = await post({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'io_capabilities', arguments: {} },
        });
        if (reply?.id === 3 && reply.result?.isError !== true) {
          const candidate = reply.result?.content?.find(
            (block) => block?.type === 'text' && block._meta === undefined,
          );
          if (typeof candidate?.text === 'string') {
            const caps = JSON.parse(candidate.text);
            const capacity = caps?.restartSessionCapacity;
            sessionPolicy = inspectSessionPolicy(caps?.sessionPolicy);
            sessionCapacity = inspectSessionCapacity(caps?.sessionCapacity);
            if (
              Number.isSafeInteger(capacity?.held) &&
              capacity.held >= 0 &&
              Number.isSafeInteger(capacity.missingProof) &&
              capacity.missingProof >= 0 &&
              capacity.missingProof <= capacity.held
            )
              restartSessionCapacity = {
                held: capacity.held,
                missingProof: capacity.missingProof,
                ...(capacity.missingProof === 0
                  ? {}
                  : {
                      nextStep:
                        'With the hub and broker stopped, run npm run recover-slots -- --backup <copy> --hub-port <port> to preview recovery. See SETUP.md#recover-slots-after-a-broker-restart for backup and apply instructions.',
                    }),
              };
          }
        }
      } catch {
        // No successful capability read means capacity is unobserved.
      }
    }
    return {
      status: 'verified',
      build: null,
      scope,
      reason: null,
      toolsListed: tools.length,
      restartSessionCapacity,
      sessionPolicy,
      sessionCapacity,
    };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

async function spawnProof(entryPath) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import(
    '@modelcontextprotocol/sdk/client/stdio.js'
  );
  // The state root is a not-yet-existing child of the throwaway parent so
  // the server creates it itself with the right owner, matching Cursor's
  // elevated-shell finding (CURSOR-S8 2.B); the doctor only removes the
  // parent afterwards.
  const stateParent = mkdtempSync(path.join(os.tmpdir(), 'node-repl-doctor-'));
  const stateDir = path.join(stateParent, 'state');
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'node-repl-doctor-cwd-'));
  const proof = {
    attempted: true,
    entry: path.basename(entryPath),
    reachable: false,
    proved: false,
    toolsListed: null,
    cell: null,
    jsResult: null,
    capabilities: null,
    cuaPayload: { source: 'io_capabilities', details: [], cause: null },
    buildFromServer: null,
    throwawayState: true,
    stderrTail: null,
    failure: null,
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath],
    cwd: workDir,
    env: {
      ...process.env,
      NODE_REPL_IO_STATE_DIR: stateDir,
    },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk;
  });
  const client = new Client({ name: 'node-repl-doctor', version: '0.0.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    proof.toolsListed = Array.isArray(tools?.tools) ? tools.tools.length : 0;
    proof.reachable = true;

    // Exact-sentinel proof of the cold path. The managed kernel does not
    // echo completion values — output goes through the stdout channel
    // (console.log), so the proof evaluates 1+1 inside a string no noise
    // can produce and requires the exact sentinel on stdout.
    // Replies no longer carry structuredContent since S17b; the envelope is
    // rebuilt through the server's own helper, with the SDK-failure fallback
    // still honoured inside it.
    const { envelopeFromReply } = await import(
      pathToFileURL(path.join(path.dirname(entryPath), 'io', 'mcp-response.js'))
        .href
    );
    // The first cell of a managed session prints the Computer Use prelude into
    // the same output channel, so the sentinel is proven on the second cell:
    // that one's output block must be exactly the sentinel.
    const primeCode = 'console.log("s5prime")';
    const primeReply = await client.callTool({
      name: 'js',
      arguments: { code: primeCode },
    });
    const primed =
      envelopeFromReply(primeReply)?.result?.terminal === 'succeeded';
    const cellCode = 'console.log("s5p"+(1+1))';
    const jsReply = await client.callTool({
      name: 'js',
      arguments: { code: cellCode },
    });
    const jsEnvelope = envelopeFromReply(jsReply);
    const exactBlock = exactSentinelBlock(jsReply, 's5p2');
    const envelopeOk = jsEnvelope?.ok === true;
    const terminal = jsEnvelope?.result?.terminal ?? null;
    proof.cell = {
      code: cellCode,
      primed,
      expectedBlock: 's5p2',
      exactBlock,
      envelopeOk,
      terminal,
    };
    proof.proved =
      primed && exactBlock && envelopeOk && terminal === 'succeeded';
    proof.jsResult = proof.proved ? 2 : null;
    if (!proof.proved) {
      proof.failure =
        'session-less js did not return a succeeded envelope with s5p2 as its own output block';
    }

    try {
      const capsReply = await client.callTool({
        name: 'io_capabilities',
        arguments: {},
      });
      const capsEnvelope = envelopeFromReply(capsReply);
      const caps =
        (capsEnvelope && typeof capsEnvelope === 'object'
          ? (capsEnvelope.result ?? null)
          : null) ??
        capsReply?.structuredContent?.result ??
        capsReply?.structuredContent ??
        null;
      if (caps && typeof caps === 'object') {
        proof.capabilities = {
          protocolVersion: caps.protocolVersion ?? null,
          backendKind: caps.backend?.native?.kind ?? null,
          sessionPolicy: inspectSessionPolicy(caps.sessionPolicy),
          sessionCapacity: inspectSessionCapacity(caps.sessionCapacity),
        };
        if (typeof caps.build === 'string') {
          proof.buildFromServer = caps.build;
        } else if (caps.build && typeof caps.build === 'object') {
          proof.buildFromServer =
            caps.build.buildId ?? JSON.stringify(caps.build).slice(0, 80);
        }
        const features = caps.capabilities?.features ?? {};
        for (const [name, leaf] of Object.entries(features)) {
          const detail = typeof leaf?.detail === 'string' ? leaf.detail : '';
          if (/cua|computer use|desktop|browser/i.test(`${name} ${detail}`)) {
            proof.cuaPayload.details.push(`${name}: ${detail.slice(0, 300)}`);
          }
        }
        if (proof.cuaPayload.details.length === 0) {
          proof.cuaPayload.cause =
            'io_capabilities reports no cua feature detail; browser/desktop state undetermined';
        }
      }
    } catch (error) {
      proof.cuaPayload.cause = `io_capabilities unreadable: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  } catch (error) {
    proof.failure = error instanceof Error ? error.message : String(error);
  } finally {
    proof.stderrTail = redactHomeEverywhere(stderr.trim().slice(-400)) || null;
    try {
      await client.close();
    } catch {
      // the child is the doctor's own; a failed close must not leak it
    }
    try {
      await transport.close?.();
    } catch {
      // same hygiene rule
    }
    // Windows releases the child's file locks only when the process actually
    // exits; removing the throwaway tree before that races EBUSY. Wait
    // bounded for the doctor's own child, then remove best-effort and report
    // whatever could not go rather than crashing the report.
    const childProcess = transport._process;
    if (childProcess && typeof childProcess.once === 'function') {
      if (childProcess.exitCode === null && childProcess.signalCode === null) {
        const { once } = await import('node:events');
        await Promise.race([
          once(childProcess, 'exit'),
          new Promise((resolve) => setTimeout(resolve, 5000)),
        ]);
      }
    } else {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const tempLeft = [];
    for (const dir of [stateParent, workDir]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        tempLeft.push(redactHome(dir));
      }
    }
    if (tempLeft.length > 0) {
      proof.tempLeft = tempLeft;
    }
  }
  return proof;
}

export async function runDoctor(options = {}) {
  const packageRoot = options.packageRoot;
  const asJson = options.json === true;
  const onlyClient = typeof options.client === 'string' ? options.client : null;
  const home = options.home ?? os.homedir();
  const skipProof = options.skipProof === true;
  const routeUrl = options.routeUrl ?? null;

  let packageVersion = null;
  try {
    packageVersion =
      JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
        .version ?? null;
  } catch {
    packageVersion = null;
  }

  const generation = `${process.platform}-${process.arch}`;
  const nativeDir = path.join(packageRoot, 'dist', 'native', generation);
  const doctor = {
    schema: 3,
    ok: false,
    buildId: null,
    packageVersion,
    entryMode: null,
    os: {
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
    },
    runtime: { node: process.version },
    nativeGeneration: generation,
    nativePresent: existsSync(nativeDir),
    releaseEligibility: RELEASE_QUALIFIED.has(generation)
      ? 'release-qualified'
      : 'development-unqualified',
    stateRoot: null,
    stateOwner: {
      status: 'unobserved',
      value: null,
      reason: 'no ownership fact has been read yet',
    },
    registered: false,
    registrations: [],
    reachable: false,
    proved: false,
    proof: null,
    stages: {
      registration: {
        status: 'none',
        scope: [],
        entries: [],
        unreadable: [],
        build: null,
      },
      local: {
        status: 'skipped',
        scope: 'not attempted',
        entry: null,
        build: null,
        cell: null,
      },
      route: {
        status: 'unverified',
        scope: 'no route given',
        build: null,
        reason: null,
      },
    },
    cua: {
      state: 'unverified',
      payload: 'unverified',
      permission: 'unobserved',
      verified: false,
      detail: 'not probed yet',
      directory: null,
      pin: null,
    },
    cuaPayload: { source: null, details: [], cause: null },
    outstandingReservations: null,
    checksumsOk: null,
    reason: null,
  };

  const distDir = path.join(packageRoot, 'dist');
  const experimentalEntry = path.join(distDir, 'experimental.js');
  const standardEntry = path.join(distDir, 'index.js');
  const hasExperimental = existsSync(experimentalEntry);
  const hasStandard = existsSync(standardEntry);
  doctor.entryMode = hasExperimental
    ? 'managed'
    : hasStandard
      ? 'standard'
      : 'unknown';

  // The state root belongs to the server; ask its own resolver rather than
  // duplicating the platform logic here.
  let stateRootRaw = null;
  if (hasExperimental) {
    try {
      const experimentalModule = await import(
        pathToFileURL(experimentalEntry).href
      );
      const resolver = experimentalModule.resolveExperimentalStateDirectory;
      if (typeof resolver === 'function') {
        stateRootRaw = resolver();
        doctor.stateRoot = redactHome(stateRootRaw);
      }
    } catch {
      doctor.stateRoot = null;
    }
  }
  // Registration is its own fact: only what the scan actually saw.
  const scan = scanRegistrations(process.platform, onlyClient, {
    home,
    hubServers: options.hubServers ?? process.env.NODE_REPL_HUB_SERVERS,
  });
  doctor.registrations = scan.entries;
  doctor.registered = scan.entries.length > 0;
  doctor.stages.registration = {
    // A config that exists and cannot be read is its own status: it is not
    // "no registration", and a doctor that skipped the proof must not call it
    // healthy.
    status:
      scan.unreadable.length > 0
        ? 'broken'
        : scan.entries.length > 0
          ? 'found'
          : 'none',
    scope: scan.examined,
    entries: scan.entries,
    unreadable: scan.unreadable,
    // A config entry names a server; it never carries a build identity.
    build: null,
  };

  // Native artifact integrity (kept as integrity, not registration).
  if (doctor.nativePresent) {
    try {
      const resolved = readManifest(distDir);
      const manifest = resolved.manifest;
      const targetDir = path.dirname(resolved.manifestPath);
      const digestOf = (entry) => {
        if (
          typeof entry?.file !== 'string' ||
          typeof entry?.sha256 !== 'string'
        ) {
          return false;
        }
        const file = path.join(targetDir, entry.file);
        return existsSync(file) && sha256File(file) === entry.sha256;
      };
      doctor.checksumsOk =
        digestOf(manifest.addon) && digestOf(manifest.worker);
      const workerHash =
        typeof manifest.worker?.sha256 === 'string'
          ? manifest.worker.sha256.slice(0, 12)
          : 'unknown';
      doctor.buildId = `${manifest.buildVersion ?? 'unknown'}+${workerHash}`;
    } catch (error) {
      doctor.checksumsOk = null;
      if (!doctor.nativePresent) {
        doctor.reason = `manifest-unreadable: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  // State-root ownership and markers, read-only. On Windows there is no
  // read-only ownership API without the query interfaces this project does
  // not use, so ownership is reported as unobserved rather than as "none".
  if (stateRootRaw !== null && existsSync(stateRootRaw)) {
    if (process.platform === 'win32') {
      doctor.stateOwner = {
        status: 'unobserved',
        value: null,
        reason:
          'Windows ownership cannot be read without a query interface this project does not use; the server proves ownership when it starts',
      };
    } else {
      try {
        const st = statSync(stateRootRaw);
        doctor.stateOwner = {
          status: 'observed',
          value: String(st.uid),
          reason: null,
        };
      } catch (error) {
        doctor.stateOwner = {
          status: 'unobserved',
          value: null,
          reason: `stat failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    try {
      const entries = readdirSync(stateRootRaw);
      const markers = entries.filter((name) =>
        /^(journal\.lock|control-v\d|drain-control)/.test(name),
      );
      doctor.outstandingReservations = {
        stateEntries: entries.length,
        controlMarkers: markers.length,
        note: 'control markers count live or uncleaned control sockets and locks, not admissions; the authoritative admission ledger is internal to a running server',
      };
    } catch {
      doctor.outstandingReservations = null;
    }
  } else if (stateRootRaw !== null) {
    doctor.stateOwner = {
      status: 'absent',
      value: null,
      reason: 'the state root does not exist yet; the first start creates it',
    };
  }

  // The local proof: a spawned server, a cold cell, and the exact output block.
  const entryPath = hasExperimental
    ? experimentalEntry
    : hasStandard
      ? standardEntry
      : null;
  if (skipProof) {
    doctor.stages.local = {
      status: 'skipped',
      scope: 'spawn proof not attempted (skipProof)',
      entry: entryPath === null ? null : path.basename(entryPath),
      build: null,
      cell: null,
    };
  } else if (entryPath === null) {
    doctor.reason = 'no-built-entry: run the build or install the package';
    doctor.stages.local = {
      status: 'unreachable',
      scope: 'no built entry to spawn',
      entry: null,
      build: null,
      cell: null,
    };
  } else {
    const proof = await spawnProof(entryPath);
    doctor.proof = {
      entry: proof.entry,
      toolsListed: proof.toolsListed,
      jsResult: proof.jsResult,
      cell: proof.cell,
      throwawayState: proof.throwawayState,
      tempLeft: proof.tempLeft ?? null,
      backendKind: proof.capabilities?.backendKind ?? null,
      sessionPolicy: proof.capabilities?.sessionPolicy ?? null,
      sessionCapacity: proof.capabilities?.sessionCapacity ?? null,
    };
    doctor.reachable = proof.reachable;
    doctor.proved = proof.proved;
    doctor.cuaPayload = proof.cuaPayload;
    if (proof.buildFromServer !== null) {
      doctor.buildId = proof.buildFromServer;
    }
    doctor.stages.local = {
      status: proof.proved
        ? 'proved'
        : proof.reachable
          ? 'reachable'
          : 'unreachable',
      scope: `spawned ${proof.entry} over stdio against a throwaway state root`,
      entry: proof.entry,
      build: doctor.buildId,
      toolsListed: proof.toolsListed,
      cell: proof.cell,
      reason: proof.failure ?? null,
    };
    if (!proof.reachable) {
      doctor.reason = `server-unreachable: ${proof.failure ?? 'spawn failed'}${
        proof.stderrTail ? ` — stderr tail: ${proof.stderrTail}` : ''
      }`;
    } else if (!proof.proved) {
      doctor.reason = `not-proved: ${proof.failure ?? 'cold js path failed'}`;
    }
  }

  // The route proof is optional and never inferred from anything else.
  // The route reports its own build or none: stamping the local build on it
  // would claim a fact the probe never read.
  doctor.stages.route = await probeRoute(routeUrl);

  // CUA: payload and permission are separate facts, and an integrity failure
  // is a failure even when everything else is healthy.
  const payload = await probeCua(packageRoot);
  const permission = await probePermissions(packageRoot);
  const cuaPayload = payload.payload;
  // An unreadable payload file is a host permission fact, not a storage bug.
  const permissionStatus =
    payload.permission === 'denied' ? 'denied' : permission.status;
  doctor.cua = {
    state: classifyCua({
      payload: cuaPayload,
      permission: permissionStatus,
    }),
    payload: cuaPayload,
    permission: permissionStatus,
    verified: payload.verified === true,
    detail: [payload.detail, permission.detail]
      .filter((value) => typeof value === 'string' && value.length > 0)
      .join('. '),
    directory:
      typeof payload.directory === 'string'
        ? redactHome(payload.directory)
        : null,
    target: payload.target ?? null,
    source: payload.source ?? null,
  };
  if (doctor.cua.payload === 'integrity') {
    doctor.reason =
      'cua-integrity: the CUA payload on disk does not match its pinned digest';
  } else if (payload.permission === 'denied' && doctor.reason === null) {
    // Only an unreadable payload file. A desktop grant macOS has not given
    // yet stays in doctor.cua; it is not a defect in the install.
    doctor.reason =
      'cua-permission: the CUA payload cannot be read on this host';
  }

  if (doctor.stages.registration.status === 'broken') {
    doctor.reason = `registration-broken: ${scan.unreadable.join(', ')} could not be read`;
  }
  // One rule in both branches: a healthy report needs a registration that
  // could be read and a local proof that passed. A skipped proof is not a
  // passed proof, and a corrupt config is not a clean machine.
  doctor.ok =
    doctor.stages.registration.status !== 'broken' &&
    doctor.proved &&
    doctor.cua.payload !== 'integrity';
  if (!doctor.ok && doctor.reason === null) {
    doctor.reason = doctor.reachable ? 'not-proved' : 'unreachable';
  }

  if (asJson) {
    writeSync(1, JSON.stringify(doctor, null, 2) + '\n');
  } else {
    const line = (label, value) =>
      writeSync(1, `${label.padEnd(24)}${value}\n`);
    line('doctor', doctor.ok ? 'ok' : `attention: ${doctor.reason}`);
    line('build id', doctor.buildId ?? 'unknown');
    line('package', doctor.packageVersion ?? 'unknown');
    line('entry mode', doctor.entryMode);
    line(
      'os',
      `${doctor.os.platform}-${doctor.os.arch} (${doctor.os.release})`,
    );
    line('node', doctor.runtime.node);
    line(
      'native generation',
      `${doctor.nativeGeneration} (${doctor.nativePresent ? 'present' : 'absent'})`,
    );
    if (!doctor.nativePresent) {
      line(
        'native cause',
        'managed I/O unavailable; standard server unaffected',
      );
    }
    line('eligibility', doctor.releaseEligibility);
    line(
      'state root',
      `${doctor.stateRoot ?? 'unknown'}${
        doctor.stateOwner.status === 'observed'
          ? ` owner ${doctor.stateOwner.value}`
          : ` ownership ${doctor.stateOwner.status}`
      }`,
    );
    line(
      'registered',
      doctor.stages.registration.status === 'found'
        ? `yes (${doctor.registrations.map((r) => r.client).join(', ')})`
        : `no entry found (${doctor.stages.registration.scope.length} files examined)${
            doctor.stages.registration.unreadable.length > 0
              ? `, unreadable: ${doctor.stages.registration.unreadable.join(', ')}`
              : ''
          }`,
    );
    line(
      'local proof',
      `${doctor.stages.local.status} (${doctor.stages.local.scope})`,
    );
    const route = doctor.stages.route;
    const routeReason = route.reason?.trimEnd();
    const routePunctuation = /[.!?]$/.test(routeReason) ? '' : '.';
    line(
      'route proof',
      route.status === 'failed'
        ? `failed (${route.scope}). ${routeReason}${routePunctuation} ${route.nextStep}`
        : `${route.status} (${route.scope})`,
    );
    const sessionPolicy =
      doctor.stages.route.status === 'verified'
        ? doctor.stages.route.sessionPolicy
        : doctor.proof?.sessionPolicy;
    if (sessionPolicy != null) {
      const max = sessionPolicy.maxSessions;
      const idle = sessionPolicy.defaultIdleMs;
      line('max sessions', `${max.value} (${max.source})`);
      line('default session idle', `${idle.value} ms (${idle.source})`);
    }
    const occupancy =
      doctor.stages.route.status === 'verified'
        ? doctor.stages.route.sessionCapacity
        : doctor.proof?.sessionCapacity;
    if (occupancy != null)
      line(
        'sessions',
        `${occupancy.used}/${occupancy.limit} (${occupancy.status})${occupancy.nextStep === undefined ? '' : ` ${occupancy.nextStep}`}`,
      );
    if (doctor.stages.route.status === 'verified') {
      const capacity = doctor.stages.route.restartSessionCapacity;
      line(
        'restart-held sessions',
        capacity == null
          ? 'unobserved through this route'
          : `${capacity.held} held, ${capacity.missingProof} missing cleanup proof${capacity.nextStep === undefined ? '' : `. ${capacity.nextStep}`}`,
      );
    }
    line(
      'cua payload',
      `${doctor.cua.state} (${doctor.cua.detail.slice(0, 90)})`,
    );
    if (doctor.outstandingReservations) {
      line(
        'state entries',
        `${doctor.outstandingReservations.stateEntries} (${doctor.outstandingReservations.controlMarkers} control markers)`,
      );
    }
  }
  return doctor;
}
