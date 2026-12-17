#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { proveResetGate } from './reset-gate.mjs';
import { resolveNativeExpectation } from './verify-host-policy.mjs';
import { hasBlockedScriptEvidence } from './verify-cua-install-evidence.mjs';
import {
  nativeSettlementFailure,
  verifyRequestId,
} from './verify-request-id.mjs';
import { classifyRegistryView } from './verify-registry.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(scriptDirectory, '..');
const npmRegistry = 'https://registry.npmjs.org';

function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  if (index < 0 || !process.argv[index + 1]) {
    throw new Error(`missing ${flag}`);
  }
  return process.argv[index + 1];
}

function run(command, args, options = {}) {
  const npm = command === 'npm' ? npmInvocation() : null;
  const result = spawnSync(
    npm?.command ?? command,
    [...(npm?.prefix ?? []), ...args],
    {
      cwd: options.cwd ?? packageRoot,
      encoding: options.capture ? 'utf8' : undefined,
      stdio: options.capture ? 'pipe' : 'inherit',
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stderr || result.stdout}` : '';
    throw new Error(`${command} exited with status ${result.status}${detail}`);
  }
  return result.stdout;
}

function npmInvocation() {
  const execPath = process.env.npm_execpath;
  if (
    execPath !== undefined &&
    execPath.endsWith('.js') &&
    existsSync(execPath)
  ) {
    return { command: process.execPath, prefix: [execPath] };
  }
  const besideNode = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  if (existsSync(besideNode)) {
    return { command: process.execPath, prefix: [besideNode] };
  }
  return { command: 'npm', prefix: [] };
}

function runNpm(args, options = {}) {
  return run('npm', args, options);
}

function spawnNpm(args, options) {
  const npm = npmInvocation();
  return spawnSync(npm.command, [...npm.prefix, ...args], options);
}

async function callTool(client, name, args = {}) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await client.callTool({ name, arguments: args });
    const envelope = envelopeFromReply(reply);
    if (envelope?.ok) return envelope.result;
    if (envelope?.error?.retryable === true && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      continue;
    }
    throw new Error(`${name}: ${JSON.stringify(envelope ?? reply)}`);
  }
}

async function runNativeExperimentalSmoke(installedRoot, target) {
  const expectedQualification = ['win32-x64', 'darwin-arm64'].includes(target)
    ? 'qualified'
    : 'development-unqualified';
  // G1 has to exercise the *default* state-root resolution a real cold install
  // uses, so the platform roots are redirected into a fresh profile and the
  // explicit override is removed rather than set. The parent of the state root
  // exists and is fresh; the root itself must not exist, so the child creates
  // and protects its own directory (CURSOR-S8 2.B).
  const profile = mkdtempSync(
    path.join(tmpdir(), 'node-repl-io-verify-profile-'),
  );
  const localAppData = path.join(profile, 'localappdata');
  const home = path.join(profile, 'home');
  const xdgState = path.join(profile, 'state');
  for (const parent of [localAppData, home, xdgState])
    mkdirSync(parent, { recursive: true });
  const defaultStateRoot =
    process.platform === 'win32'
      ? path.join(localAppData, 'node-repl-io')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'node-repl-io')
        : path.join(xdgState, 'node-repl-io');
  if (existsSync(defaultStateRoot))
    throw new Error(
      `the G1 state root already exists, so the child did not create it: ${defaultStateRoot}`,
    );
  const work = mkdtempSync(path.join(tmpdir(), 'node-repl-io-verify-cwd-'));
  const env = {
    ...process.env,
    LOCALAPPDATA: localAppData,
    XDG_STATE_HOME: xdgState,
    HOME: home,
    NODE_REPL_IO_BYTE_PATH: 'rust',
  };
  delete env.NODE_REPL_IO_STATE_DIR;
  delete env.NATIVE_IO_DEVELOPMENT_ROOT;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(installedRoot, 'dist', 'experimental.js')],
    cwd: work,
    env,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk;
  });
  const client = new Client({
    name: 'node-repl-native-package-smoke',
    version: '0',
  });
  try {
    await client.connect(transport);
    const capabilities = await callTool(client, 'io_capabilities');
    if (capabilities.backend?.native?.kind !== 'rust') {
      throw new Error(
        `expected native rust selection, received ${JSON.stringify(capabilities.backend)}`,
      );
    }
    const detail =
      capabilities.capabilities?.features?.['io.process.spawn']?.detail ?? '';
    const unqualified = detail.includes('development-unqualified');
    if (expectedQualification === 'qualified' && unqualified) {
      throw new Error(`qualified target reported unqualified: ${detail}`);
    }
    if (expectedQualification === 'development-unqualified' && !unqualified) {
      throw new Error(`unqualified target did not report its class: ${detail}`);
    }
    // G1: a cold caller on the managed entry, using only the fields the
    // listing requires. The reply is read from its text blocks, never from
    // structuredContent (S17b removed it), so this gate reads the payload,
    // metadata and clock blocks are told apart by their _meta markers.
    const listed = await client.listTools();
    const jsTool = listed.tools.find((tool) => tool.name === 'js');
    const resetTool = listed.tools.find((tool) => tool.name === 'js_reset');
    if (jsTool === undefined || resetTool === undefined)
      throw new Error('the managed entry does not list js and js_reset');
    const requiredOf = (tool) =>
      ((tool.inputSchema ?? {}).required ?? []).join(',');
    if (requiredOf(jsTool) !== 'code')
      throw new Error(`js must require only code, got [${requiredOf(jsTool)}]`);
    if (requiredOf(resetTool) !== '')
      throw new Error(
        `js_reset must require nothing, got [${requiredOf(resetTool)}]`,
      );
    const replyText = (reply) =>
      (reply.content ?? [])
        .filter((block) => block.type === 'text')
        .filter((block) => {
          const meta = block._meta ?? {};
          return (
            meta['node-repl/response-metadata'] === undefined &&
            meta['node-repl/response-clock'] === undefined
          );
        })
        .map((block) => block.text ?? '')
        .join('\n');
    // First attempt, no retries: a retryable refusal here is a gate failure.
    const cold = await client.callTool({
      name: 'js',
      arguments: { code: "console.log('COLD:' + (6 * 7))" },
    });
    if (cold.isError === true || !replyText(cold).includes('COLD:42'))
      throw new Error(
        `a code-only js call did not print the sentinel: ${replyText(cold)}`,
      );
    const bare = await client.callTool({
      name: 'js',
      arguments: { code: '6 * 7' },
    });
    if (bare.isError === true)
      throw new Error(`a bare expression failed: ${replyText(bare)}`);
    if (
      !replyText(bare).includes('42') &&
      !/nodeRepl\.write|console\.log/.test(String(jsTool.description ?? ''))
    )
      throw new Error(
        'a bare expression produced no output and the js description does not say how to print',
      );
    if (!existsSync(defaultStateRoot))
      throw new Error(
        `the managed entry did not create its default state root: ${defaultStateRoot}`,
      );
    await proveResetGate(client);

    const opened = await callTool(client, 'session_open', {
      requestId: verifyRequestId(capabilities.retryTimestamp),
      cwd: work,
    });
    const session = opened.handle;
    const cell = await callTool(client, 'js', {
      session,
      requestId: verifyRequestId(capabilities.retryTimestamp),
      code: 'console.log("VERIFY_JS " + JSON.stringify({sum: 2 + 3}))',
    });
    if (!/VERIFY_JS \{"sum":5\}/.test(cell.text)) {
      throw new Error(`experimental js cell failed: ${JSON.stringify(cell)}`);
    }
    const expected = 'verify-native-io-bytes';
    const run = await callTool(client, 'io_run', {
      session,
      requestId: verifyRequestId(capabilities.retryTimestamp),
      spec: {
        kind: 'spawn',
        mode: 'bytes',
        program: process.execPath,
        args: ['-e', `process.stdout.write(${JSON.stringify(expected)})`],
        output: { capture: 'artifact', digest: 'sha-256' },
        deadlineMs: 30_000,
      },
    });
    const operation = run.operation.operationId;
    let status;
    const until = Date.now() + 60_000;
    do {
      status = (
        await callTool(client, 'io_wait', {
          session,
          operation,
          maxWaitMs: 500,
        })
      ).status;
      if (
        status.terminal !== null &&
        status.cleanupComplete &&
        status.outputComplete &&
        status.cleanupCertainty === 'proved'
      )
        break;
    } while (Date.now() < until);
    const settlementFailure = nativeSettlementFailure(status);
    if (settlementFailure !== null) {
      throw new Error(settlementFailure);
    }
    const stdout = status.streams.find(
      (stream) => stream.stream.kind === 'process-stdout',
    );
    if (!stdout) throw new Error('native operation had no stdout stream');
    const page = await callTool(client, 'io_read', {
      session,
      selector: {
        operation,
        streamNumber: stdout.stream.streamNumber,
        direction: 'out',
      },
      cursor: 0,
      maxBytes: 1024,
      decoder: 'bytes',
    });
    const text = Buffer.from(page.data, 'base64').toString('utf8');
    if (text !== expected) {
      throw new Error(`native io_read returned ${JSON.stringify(text)}`);
    }
  } catch (error) {
    const suffix = stderr === '' ? '' : `\nstderr tail: ${stderr.slice(-2000)}`;
    throw new Error(
      `native experimental smoke failed for ${target}: ${error instanceof Error ? error.message : String(error)}${suffix}`,
    );
  } finally {
    await client.close().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

for (let index = 2; index < process.argv.length; index++) {
  const flag = process.argv[index];
  if (flag === '--skip-registry-check') continue;
  if (flag !== '--output-dir' && flag !== '--native-expectation') {
    throw new Error('unsupported verify-package option: ' + flag);
  }
  const value = process.argv[++index];
  if (!value || value.startsWith('--')) throw new Error('missing ' + flag);
}

// A fresh output directory per run is the gate default: stale tarballs from
// an earlier verification can never contaminate the artifact under test.
const outputDirectory = process.argv.includes('--output-dir')
  ? path.resolve(valueAfter('--output-dir'))
  : mkdtempSync(path.join(tmpdir(), 'node-repl-verify-'));
console.log(`verify output directory: ${outputDirectory}`);
// The native bundle is part of the shipped artifact, so verification defaults
// to the host target: a bare run can no longer pass while skipping the native
// manifest and smoke checks. --native-expectation overrides for explicitness
// in CI; a host whose platform-architecture has no native target cannot
// verify the artifact at all and fails here rather than passing falsely.
const nativeExpectation = resolveNativeExpectation(
  process.argv,
  process.platform,
  process.arch,
);
// Qualification runs execute against a tree whose version is not yet
// released: the registry integrity comparison and the publish dry-run are
// release-phase checks and would throw on every pre-release qualification.
const skipRegistryCheck = process.argv.includes('--skip-registry-check');

const manifest = JSON.parse(
  readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
);
if (manifest.name !== '@qwen-code/node-repl-mcp') {
  throw new Error(`unexpected package name ${manifest.name}`);
}

mkdirSync(outputDirectory, { recursive: true });
run('npm', ['run', 'build:native']);
const { envelopeFromReply } = await import('../dist/io/mcp-response.js');
const packOutputRaw = JSON.parse(
  runNpm(['pack', '.', '--pack-destination', outputDirectory, '--json'], {
    capture: true,
  }),
);
// npm pack --json emits an array of pack descriptors, but workspace-aware
// npm versions may key the same descriptors by package name in an object.
const packOutput = Array.isArray(packOutputRaw)
  ? packOutputRaw
  : packOutputRaw !== null && typeof packOutputRaw === 'object'
    ? Object.values(packOutputRaw)
    : [];
if (packOutput.length !== 1) {
  throw new Error('npm pack did not produce exactly one package');
}

const packed = packOutput[0];
if (packed.name !== manifest.name || packed.version !== manifest.version) {
  throw new Error(
    `packed identity ${packed.name}@${packed.version} does not match source`,
  );
}
const packedPaths = packed.files.map((entry) => entry.path);
for (const required of [
  'LICENSE',
  'NOTICE',
  'README.md',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/kernel-manager.js',
  'dist/mcp-server.js',
  'dist/experimental.js',
  'dist/experimental-server.js',
  'dist/io/file-identity-probe.js',
  'dist/runtime/kernel.mjs',
  'dist/runtime/module-loader.mjs',
  'dist/runtime/managed-io.mjs',
  'dist/runtime/managed-io-facade.mjs',
  'dist/runtime/desktop-host.mjs',
  'dist/runtime/tree-sitter-javascript.wasm',
]) {
  if (!packedPaths.includes(required)) {
    throw new Error(`packed Node REPL is missing ${required}`);
  }
}
if (nativeExpectation !== null) {
  const nativeManifest = `dist/native/${nativeExpectation}/native-io.manifest.json`;
  if (!packedPaths.includes(nativeManifest)) {
    throw new Error(
      `packed Node REPL is missing the expected native target bundle ${nativeExpectation}`,
    );
  }
}
const forbidden = packedPaths.find(
  (entry) => entry.startsWith('src/') || entry.includes('.test.'),
);
if (forbidden) {
  throw new Error(`packed Node REPL contains development source: ${forbidden}`);
}

const tarball = path.join(outputDirectory, packed.filename);
const tarballs = readdirSync(outputDirectory).filter((entry) =>
  entry.endsWith('.tgz'),
);
if (tarballs.length !== 1 || tarballs[0] !== packed.filename) {
  throw new Error(
    `expected exactly one Node REPL tarball, found ${tarballs.join(', ')}`,
  );
}
if (!skipRegistryCheck) {
  const remoteIntegrityResult = spawnNpm(
    [
      'view',
      `${packed.name}@${packed.version}`,
      'dist.integrity',
      `--registry=${npmRegistry}`,
    ],
    { cwd: packageRoot, encoding: 'utf8', stdio: 'pipe' },
  );
  if (remoteIntegrityResult.error) throw remoteIntegrityResult.error;
  const remote = classifyRegistryView({
    status: remoteIntegrityResult.status,
    stdout: remoteIntegrityResult.stdout ?? '',
    stderr: remoteIntegrityResult.stderr ?? '',
  });
  if (remote.kind === 'outage') {
    // An unreachable registry is not an absent version: publishing a dry run
    // against it would report success while nothing was compared.
    throw new Error(`registry comparison could not run: ${remote.detail}`);
  }
  if (remote.kind === 'integrity') {
    if (remote.integrity !== packed.integrity) {
      throw new Error(
        `${packed.name}@${packed.version} already exists with different integrity`,
      );
    }
  } else {
    run('npm', [
      'publish',
      tarball,
      '--dry-run',
      '--access',
      'public',
      '--json',
      `--registry=${npmRegistry}`,
    ]);
  }
}

const consumer = mkdtempSync(path.join(tmpdir(), 'qwen-node-repl-consumer-'));
// The install below must exercise the documented CUA SDK approval and install
// path for real: point the SDK cache at a fresh empty directory so nothing
// can be satisfied from a warm developer cache.
const cuaCache = mkdtempSync(path.join(tmpdir(), 'qwen-cua-cache-'));
process.env.QWEN_CUA_SDK_CACHE_DIR = cuaCache;
// Hermeticity: an explicit payload directory inherited from the parent
// environment would override the empty cache in the SDK's own search order
// and let a warm developer payload replace the proof, so it is stripped for
// this process and every child it spawns.
delete process.env.QWEN_CUA_SDK_NATIVE_DIR;
const textOf = (result) =>
  (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');

try {
  writeFileSync(
    path.join(consumer, 'package.json'),
    `${JSON.stringify(
      { name: 'node-repl-release-smoke', private: true, type: 'module' },
      null,
      2,
    )}\n`,
  );
  // npm prints install-script blocking notices on stderr, so both streams
  // are captured here: the blocked control below needs npm's own evidence.
  const installRun = spawnNpm(
    [
      'install',
      tarball,
      '--no-audit',
      '--no-fund',
      `--registry=${npmRegistry}`,
    ],
    { cwd: consumer, encoding: 'utf8' },
  );
  if (installRun.error) throw installRun.error;
  const installOutput = `${installRun.stdout ?? ''}
${installRun.stderr ?? ''}`;
  process.stdout.write(installOutput);
  if (installRun.status !== 0) {
    throw new Error(`npm install exited with status ${installRun.status}`);
  }

  const installedRoot = path.join(
    consumer,
    'node_modules',
    '@qwen-code',
    'node-repl-mcp',
  );
  // npm lifecycle policy: npm >= 12 blocks dependency install scripts until
  // they are approved; earlier npm runs them during install. The verifier
  // proves the path matching the npm actually in use, because CI qualifies
  // the package on Node 22 with npm 10 while current workstations carry npm
  // 12. Either way the final check below passes only a verified digest.
  const npmVersion = runNpm(['--version'], {
    cwd: consumer,
    capture: true,
  }).trim();
  const npmMajor = Number.parseInt(npmVersion.split('.')[0], 10);
  if (!Number.isInteger(npmMajor)) {
    throw new Error(`npm version is not parseable: ${npmVersion}`);
  }
  console.log(`consumer npm version: ${npmVersion}`);
  if (npmMajor >= 12) {
    // Negative control: with scripts blocked, the payload check must be
    // exactly 'missing' at the resolved installed SDK version - unpinned,
    // unreadable or mismatch prove nothing about the block and fail here.
    const blocked = await checkCuaPayload(cuaCache, installedRoot);
    if (
      typeof blocked.sdkVersion !== 'string' ||
      blocked.sdkVersion.length === 0
    ) {
      throw new Error(
        'blocked-postinstall control failed: the installed SDK version did not resolve',
      );
    }
    if (blocked.verdict.outcome !== 'missing') {
      throw new Error(
        `blocked-postinstall control failed: expected missing, received ${blocked.verdict.outcome} (${blocked.verdict.detail ?? 'no detail'})`,
      );
    }
    // npm's own blocked-script evidence must be in the install output, or
    // the 'missing' above could come from anywhere.
    if (!hasBlockedScriptEvidence(installOutput, blocked.sdkVersion)) {
      throw new Error(
        `blocked-postinstall control failed: install output carries no blocked-script evidence: ${(installOutput ?? '').slice(0, 400)}`,
      );
    }
    console.log(
      `blocked-postinstall control: payload missing with blocked-script evidence before approval`,
    );
    // The documented approval and install path (SETUP.md): approve the SDK
    // install script, then reinstall so the payload actually downloads.
    runNpm(['install-scripts', 'approve', '@qwen-code/cua-sdk'], {
      cwd: consumer,
    });
    runNpm(
      ['install', '--no-audit', '--no-fund', `--registry=${npmRegistry}`],
      {
        cwd: consumer,
      },
    );
    // A bare reinstall can no-op when the tree is unchanged, so the
    // lifecycle is rerun explicitly: the payload must come from the
    // approved script, never from a no-op.
    runNpm(['rebuild', '@qwen-code/cua-sdk'], { cwd: consumer });
  }
  const installedManifest = JSON.parse(
    readFileSync(path.join(installedRoot, 'package.json'), 'utf8'),
  );
  if (
    installedManifest.name !== manifest.name ||
    installedManifest.version !== manifest.version
  ) {
    throw new Error('clean install resolved the wrong Node REPL package');
  }
  const serverEntry = path.join(installedRoot, 'dist', 'index.js');
  if (!existsSync(serverEntry)) {
    throw new Error('clean install is missing the Node REPL entry point');
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: consumer,
  });
  const client = new Client({
    name: 'node-repl-package-smoke',
    version: '0.0.0',
  });
  try {
    await client.connect(transport);
    const instructions = client.getInstructions() ?? '';
    if (
      instructions.length === 0 ||
      instructions.length >= 256 ||
      !instructions.includes('runtime documentation') ||
      instructions.includes('Computer Use')
    ) {
      throw new Error(
        'MCP initialize instructions are not the minimal Node REPL contract',
      );
    }
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name).sort();
    if (names.join(',') !== 'js,js_reset') {
      throw new Error(`unexpected MCP tools: ${names.join(',')}`);
    }

    const initial = await client.callTool({
      name: 'js',
      arguments: { code: '1;' },
    });
    if (initial.isError || !textOf(initial).includes('cua.desktop'))
      throw new Error(
        'clean package did not preload matching runtime documentation',
      );
    await proveResetGate(client);
  } finally {
    await client.close();
  }
  await runNativeExperimentalSmoke(installedRoot, nativeExpectation);
  const final = await checkCuaPayload(cuaCache, installedRoot);
  if (final.verdict.outcome !== 'verified') {
    throw new Error(
      `CUA payload ${final.verdict.outcome}: ${final.verdict.detail ?? 'no detail'}`,
    );
  }
  console.log(
    `CUA payload verified: ${final.verdict.cacheKey} (${final.verdict.files.length} pinned files, source ${final.located.source})`,
  );
} finally {
  rmSync(consumer, { recursive: true, force: true });
  rmSync(cuaCache, { recursive: true, force: true });
}

// QA-05 pack half: the payload the documented install path produced inside
// the empty cache is validated against the pinned digests in
// dist/cua-payload-pin.js (the security pin module). The pins are the only
// pass: missing, unreadable, unpinned and mismatch all fail the caller,
// mismatch as an integrity failure. Nothing is loaded or driven - digests
// only. The SDK package is resolved with Node's own node_modules walk from
// the installed entry, so npm's hoisted layout and a nested layout both
// resolve; the package root is handed to the locator so a payload shipped
// inside the dependency is found too.
async function checkCuaPayload(cacheDirectory, installedRoot) {
  let pinModule;
  try {
    pinModule = await import(
      pathToFileURL(path.join(packageRoot, 'dist', 'cua-payload-pin.js')).href
    );
  } catch {
    throw new Error(
      'CUA payload unpinned: dist/cua-payload-pin.js is absent, so the payload cannot be verified',
    );
  }
  let sdkPackageRoot = null;
  let dir = installedRoot;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', '@qwen-code', 'cua-sdk');
    if (existsSync(path.join(candidate, 'package.json'))) {
      sdkPackageRoot = candidate;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // The installed SDK version names the cache directory; a payload of any
  // other version is located and then reported unpinned, never passed.
  const installedSdkVersion =
    sdkPackageRoot === null
      ? undefined
      : JSON.parse(
          readFileSync(path.join(sdkPackageRoot, 'package.json'), 'utf8'),
        ).version;
  const env = { ...process.env, QWEN_CUA_SDK_CACHE_DIR: cacheDirectory };
  delete env.QWEN_CUA_SDK_NATIVE_DIR;
  const located = pinModule.locateCuaPayload({
    env,
    sdkVersion: installedSdkVersion,
    sdkPackageRoot: sdkPackageRoot ?? undefined,
  });
  const verdict = await pinModule.verifyCuaPayload({
    directory: located?.directory ?? null,
    sdkVersion: installedSdkVersion,
  });
  return { verdict, located, sdkVersion: installedSdkVersion };
}

process.stdout.write(
  `${JSON.stringify({
    name: packed.name,
    version: packed.version,
    tarball,
    integrity: packed.integrity,
    fileCount: packed.files.length,
    nativeExpectation,
  })}\n`,
);
