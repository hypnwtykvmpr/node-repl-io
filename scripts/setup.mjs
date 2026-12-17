#!/usr/bin/env node
/**
 * One-command source setup for the node-repl-io workspace.
 *
 * Idempotent: safe to run repeatedly. Checks prerequisites, runs the pinned
 * frozen install, builds node-repl and provisions its native I/O bundle,
 * then prints the MCP client configuration for managed I/O.
 *
 * Never installs system tooling, and never touches client settings.
 * The CUA SDK provisions its native runtime for the installed SDK version.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// The chooser lives with the package so the io lane can test it directly.
import {
  chooseSetupShape,
  defaultStateRoot,
  hubRoutes,
  hubUrlFrom,
  localHubConflict,
  stdioEnvFor,
} from '../packages/node-repl/scripts/setup-state.mjs';

// Arguments are parsed and refused before step 1: a bad value must cost a
// second, not a full install, build and smoke run.
const KNOWN_CLIENTS = ['claude', 'cursor', 'codex', 'vscode', 'qwen', 'crush'];
const PROBE_BUDGET_MS = 4000;
const PROBE_RETRY_DELAY_MS = 250;
const argvTail = process.argv.slice(2);
const flagValue = (name) => {
  const index = argvTail.indexOf(name);
  if (index < 0) return null;
  const next = argvTail[index + 1];
  // A flag at the end, or one followed by another flag, has no value.
  if (typeof next !== 'string' || next.startsWith('--')) return null;
  return next;
};
const wantsLocal = argvTail.includes('--local');
const clientName = flagValue('--client');
const rawHub = flagValue('--hub');
const allowRemoteHub = argvTail.includes('--allow-remote-hub');
const hubRequested =
  rawHub !== null || Boolean(process.env['NODE_REPL_IO_HUB_URL']);
const refuse = (message) => {
  console.error(`\n${message}`);
  process.exit(1);
};
if (argvTail.includes('--client') && clientName === null)
  refuse('--client needs a client name, e.g. --client crush');
if (clientName !== null && !KNOWN_CLIENTS.includes(clientName))
  refuse(`unknown client "${clientName}"; known: ${KNOWN_CLIENTS.join(', ')}.`);
if (argvTail.includes('--hub') && (rawHub === null || rawHub.length === 0))
  refuse('--hub needs a URL value, e.g. --hub http://127.0.0.1:8790');
const flagConflict = localHubConflict({ hubArg: rawHub, wantsLocal });
if (flagConflict !== null) refuse(flagConflict);

let routes;
try {
  routes = hubRoutes(hubUrlFrom({ hubArg: rawHub }));
} catch {
  const source = rawHub === null ? 'NODE_REPL_IO_HUB_URL' : '--hub';
  refuse(
    `${source} needs an http(s) URL without credentials, a query or a fragment.`,
  );
}
if (routes.cleartext && !allowRemoteHub)
  refuse(
    `The hub at ${routes.host} uses cleartext HTTP outside loopback. Use HTTPS or a loopback tunnel, or pass --allow-remote-hub if you trust the network.`,
  );
if (routes.cleartext)
  console.warn(
    `The hub at ${routes.host} uses cleartext HTTP. Code and results will travel without TLS.`,
  );

import {
  detectWindowsElevation,
  ELEVATED_WINDOWS_NOTICE,
} from './windows-elevation.mjs';
import {
  currentWindowsUserSid,
  ensureStateRoot,
  resolveWindowsStateRoot,
} from './windows-state-root.mjs';

const root = realpathSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
);
const isWin = process.platform === 'win32';
const failures = [];

const step = (label) => console.log(`\n==> ${label}`);
const fail = (label, detail) => {
  failures.push(label);
  console.error(`FAIL  ${label}${detail ? `\n      ${detail}` : ''}`);
};
const run = (label, command, args, options = {}) => {
  const useShell = options.shell ?? false;
  const result = useShell
    ? spawnSync([command, ...args].join(' '), {
        cwd: options.cwd ?? root,
        stdio: 'inherit',
        windowsHide: true,
        shell: true,
        env: process.env,
      })
    : spawnSync(command, args, {
        cwd: options.cwd ?? root,
        stdio: 'inherit',
        windowsHide: true,
        env: process.env,
      });
  if (result.status !== 0) {
    fail(
      label,
      `${command} exited with ${result.status ?? result.error?.message}`,
    );
    if (options.report) {
      return false;
    }
    console.error(
      `\nsetup incomplete: ${label} failed. Fix the cause above and re-run; no configuration prints for a partial setup.`,
    );
    process.exit(1);
  }
  return true;
};

// 1. Prerequisites.
step('checking prerequisites');
const [major, minor] = process.version
  .slice(1)
  .split('.')
  .map((part) => Number(part));
// The pinned pnpm requires Node >=22.13; anything older fails inside the
// required package manager long after this check would have caught it.
if (major < 22 || (major === 22 && minor < 13)) {
  fail(
    'node version',
    `Node.js 22.13 or later is required; this is ${process.version}. Install a current Node 22.13 or later and re-run.`,
  );
} else {
  console.log(`node ${process.version} ok`);
}
const corepackProbe = spawnSync('corepack --version', {
  stdio: 'pipe',
  windowsHide: true,
  shell: true,
});
if (corepackProbe.status !== 0) {
  fail(
    'corepack',
    major >= 25
      ? 'corepack is missing. Node.js 25 and later no longer include it; run `npm install -g corepack` and re-run this setup.'
      : 'corepack is missing or disabled. Run `corepack enable` and re-run this setup.',
  );
} else {
  console.log(`corepack ${String(corepackProbe.stdout).trim()} ok`);
}
const pinnedPm = JSON.parse(
  readFileSync(path.join(root, 'package.json'), 'utf8'),
).packageManager;
console.log(`package manager pinned: ${pinnedPm}`);
// Elevation is information, never a refusal: the server owns its state as the
// interactive user even from an elevated shell. What elevation changes is
// whether a state root left by an older elevated run is repaired here or its
// repair command is printed.
const windowsElevation = isWin ? detectWindowsElevation() : { elevated: false };
if (isWin) {
  console.log(
    windowsElevation.elevated
      ? ELEVATED_WINDOWS_NOTICE
      : 'windows shell is non-elevated ok',
  );
}

if (failures.length) {
  console.error(
    '\nprerequisites missing; fix the items above and re-run. Nothing was installed or changed.',
  );
  process.exit(1);
}

// Choose the route before building or touching any selected state root.
const hubServing = await probeHub(routes.mcp);
const shape = chooseSetupShape({
  clientName: clientName ?? 'local',
  hubServing,
  hubIsLoopback: routes.loopback,
  wantsLocal,
  hubRequested,
  defaultRoot: defaultStateRoot(),
});

// 2. Pinned frozen install (idempotent; also runs cua-sdk postinstall provisioning).
step('installing pinned dependencies (frozen lockfile)');
if (
  !run('frozen install', 'corepack', ['pnpm', 'install', '--frozen-lockfile'], {
    shell: isWin,
    report: true,
  })
) {
  console.error(
    '\ninstall failed; the lockfile and manifests must agree. Re-run after correcting the reported package.',
  );
  process.exit(1);
}

// 3. Build node-repl and provision the native I/O bundle in one pass.
//    build.mjs wipes dist on entry, so a reuse check after a plain build can
//    never trigger, and a plain build would delete a provisioned bundle.
//    Cargo's own cache makes repeat builds cheap; when cargo is missing, the
//    only honest reuse is an already-complete dist, which we then keep as-is.
const nrDir = path.join(root, 'packages', 'node-repl');
const platformKey = `${process.platform}-${process.arch}`;
const manifestPath = path.join(
  nrDir,
  'dist',
  'native',
  platformKey,
  'native-io.manifest.json',
);
const serverBuilt =
  existsSync(path.join(nrDir, 'dist', 'index.js')) &&
  existsSync(path.join(nrDir, 'dist', 'experimental.js'));
const cargoProbe = spawnSync('cargo --version', {
  stdio: 'pipe',
  windowsHide: true,
  shell: true,
});
if (cargoProbe.status === 0) {
  step('building node-repl with native I/O provisioning');
  console.log(`cargo ${String(cargoProbe.stdout).trim()} ok`);
  // The provisioning build runs cargo with --offline --locked, so the pinned
  // dependency set must already be in cargo's cache. cargo fetch with the
  // workspace lockfile is the one online step; running it inside native-io
  // makes rustup resolve the pinned toolchain from rust-toolchain.toml. The
  // build itself compiles for the host target only: no cross toolchain, no
  // system changes.
  const nativeRoot = path.join(nrDir, 'native-io');
  if (
    !run('cargo fetch (pinned lockfile)', 'cargo', ['fetch', '--locked'], {
      cwd: nativeRoot,
      shell: isWin,
      report: true,
    })
  ) {
    console.error(
      '\ncargo fetch failed; the native crate dependencies could not be downloaded. Check the network and re-run.',
    );
    process.exit(1);
  }
  run(
    'build node-repl with native bundle',
    process.execPath,
    ['build.mjs', '--native'],
    { cwd: nrDir },
  );
} else if (serverBuilt && existsSync(manifestPath)) {
  console.log(
    `cargo not found; keeping the built server and the provisioned ${platformKey} bundle as-is.`,
  );
  console.log(
    'install Rust through rustup (https://rustup.rs) and re-run if you change sources and need a rebuild.',
  );
} else {
  fail(
    'native provisioning',
    'no provisioned native bundle exists and cargo (Rust) is missing. Install Rust through rustup (https://rustup.rs) and re-run this setup.',
  );
  console.error(
    '\nsetup incomplete: native provisioning failed. Fix the cause above and re-run; no configuration prints for a partial setup.',
  );
  process.exit(1);
}

// On the two development-only targets the loader admits the bundle only from
// the explicit development root, so the smoke and the printed configuration
// must both carry that declaration with the exact same value. Everywhere else
// the variable stays absent and installed-target behavior is unchanged.
const devOnlyTargets = new Set(['darwin-x64', 'linux-arm64']);
let devRootEnv = {};
if (devOnlyTargets.has(platformKey)) {
  const nativeDist = path.join(nrDir, 'dist', 'native');
  let canonical;
  try {
    canonical = realpathSync(nativeDist);
  } catch {
    canonical = path.resolve(nativeDist);
  }
  devRootEnv = { NATIVE_IO_DEVELOPMENT_ROOT: canonical };
  process.env['NATIVE_IO_DEVELOPMENT_ROOT'] = canonical;
  console.log(
    `development-only target ${platformKey}: the managed server and its configuration carry NATIVE_IO_DEVELOPMENT_ROOT=${canonical}`,
  );
}

// 3b. A state root owned by someone other than the interactive user (left by
//     an older elevated run) is refused by the server for good. Detect it now:
//     an elevated setup repairs it, an unelevated one prints the exact command.
if (isWin && shape.kind !== 'hub') {
  step('checking the state root ownership');
  const { loadOwnershipBootstrap } = await import(
    pathToFileURL(path.join(nrDir, 'dist', 'io', 'native-ownership.js')).href
  );
  const declaredRoot = process.env['NATIVE_IO_DEVELOPMENT_ROOT'];
  const loaded = loadOwnershipBootstrap(
    declaredRoot === undefined ? {} : { root: declaredRoot },
  );
  const stateRoot =
    shape.root ?? shape.declaredRoot ?? resolveWindowsStateRoot(process.env);
  if (!loaded.available) {
    fail(
      'state root ownership',
      `the native bootstrap is unavailable (${loaded.reason}), so ${stateRoot} cannot be checked.`,
    );
  } else {
    const outcome = ensureStateRoot({
      root: stateRoot,
      bootstrap: loaded.bootstrap,
      elevated: windowsElevation.elevated,
      sid: currentWindowsUserSid(),
    });
    if (outcome.state === 'absent') {
      console.log(`no state root yet at ${stateRoot}; the server creates it`);
    } else if (outcome.state === 'ok') {
      console.log(`state root ${stateRoot} is owned by you and private ok`);
    } else if (outcome.state === 'repaired') {
      console.log(
        `state root ${stateRoot} was owned by another account; ownership repaired for your user and the private ACL reapplied`,
      );
    } else if (outcome.state === 'needs-elevated-repair') {
      fail(
        'state root ownership',
        `${stateRoot} is owned by another account (an older elevated run created it), and the server refuses it until that is repaired. ${outcome.nextStep}`,
      );
    } else {
      fail(
        'state root ownership',
        `${outcome.message}${outcome.command ? ` To repair by hand from an elevated prompt: ${outcome.command}` : ''}`,
      );
    }
  }
  if (failures.length) {
    console.error(
      `\nsetup incomplete: ${failures.join(', ')}. Fix the items above and re-run; no configuration prints for a partial setup.`,
    );
    process.exit(1);
  }
}

// 4. Verify both server handshakes with the shipped smokes, including the
//    managed I/O server the printed configuration points at.
step('verifying the MCP handshakes');
run('mcp smoke', process.execPath, ['scripts/mcp-smoke.mjs'], { cwd: nrDir });
run('managed io smoke', process.execPath, ['scripts/mcp-smoke-managed.mjs'], {
  cwd: nrDir,
});

// 5. Print the chosen registration in the requested client's format.
const experimentalEntry = realpathSync(
  path.join(nrDir, 'dist', 'experimental.js'),
);
const stdioEntry = {
  command: process.execPath,
  args: [experimentalEntry],
  cwd: root,
  env: stdioEnvFor(
    { root: shape.root, isolated: shape.kind === 'local-isolated' },
    { NODE_REPL_IO_BYTE_PATH: 'rust', ...devRootEnv },
    shape.declaredRoot ?? null,
  ),
};
// These clients use the directory they launch the child in. A separate
// session or a module root lets users choose a workspace there.
const { cwd: _cwd, ...withoutCwd } = stdioEntry;
const http = { type: 'http', url: routes.mcp };
const isHub = shape.kind === 'hub';
let printed;
if (clientName === 'codex') {
  const tomlEnv = Object.entries(stdioEntry.env)
    .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
    .join('\n');
  printed = isHub
    ? `[mcp_servers.node-repl]\nurl = ${JSON.stringify(routes.mcp)}`
    : `[mcp_servers.node-repl]\ncommand = ${JSON.stringify(stdioEntry.command)}\nargs = ${JSON.stringify(stdioEntry.args)}\ncwd = ${JSON.stringify(stdioEntry.cwd)}\n\n[mcp_servers.node-repl.env]\n${tomlEnv}`;
} else {
  const entries = {
    claude: {
      wrapper: 'mcpServers',
      entry: isHub ? { type: 'sse', url: routes.sse } : withoutCwd,
    },
    cursor: {
      wrapper: 'mcpServers',
      entry: isHub ? { url: routes.sse } : withoutCwd,
    },
    vscode: {
      wrapper: 'servers',
      entry: isHub ? http : { type: 'stdio', ...stdioEntry },
    },
    qwen: {
      wrapper: 'mcpServers',
      entry: isHub ? { httpUrl: routes.mcp } : stdioEntry,
    },
    crush: {
      wrapper: 'mcp',
      entry: isHub ? http : { type: 'stdio', ...withoutCwd },
    },
  };
  const { wrapper, entry } =
    clientName === null
      ? { wrapper: 'mcpServers', entry: isHub ? http : stdioEntry }
      : entries[clientName];
  printed = JSON.stringify({ [wrapper]: { 'node-repl': entry } }, null, 2);
}

const configuredRoute =
  clientName === 'claude' || clientName === 'cursor' ? routes.sse : routes.mcp;
const label = isHub
  ? `${shape.unverified ? 'unverified' : 'verified'} hub at ${configuredRoute}${
      rawHub === null && hubRequested ? ', from NODE_REPL_IO_HUB_URL' : ''
    }`
  : shape.kind === 'local-isolated'
    ? `local stdio, own state directory ${shape.root}`
    : 'local stdio';
console.log(`\n==> ${clientName ?? 'MCP'} configuration (${label})\n`);
console.log(
  'Paste this entry into your client settings. Setup leaves those settings alone.\n',
);
console.log(printed);
if (isHub && shape.unverified)
  console.warn(
    `The node-repl hub did not answer with a valid initialize reply. Check it with npm run doctor -- --route ${routes.mcp}`,
  );
else if (!isHub && !hubServing && !wantsLocal)
  console.log(
    'The default hub is unverified. The entry above uses local stdio.',
  );
if (isHub && !shape.unverified && routes.loopback)
  console.log(
    'The probe checks the MCP server name. Use a local hub you trust.',
  );
if (!isHub && ['claude', 'cursor', 'crush'].includes(clientName))
  console.log(
    'This client chooses the launch directory. For a project workspace, call session_open with its absolute cwd.',
  );

const standardEntry = realpathSync(path.join(nrDir, 'dist', 'index.js'));
console.log(
  `\nOptional standard JavaScript-only entry point: ${standardEntry}`,
);
console.log('Use that path in the args of a local stdio entry.');
console.log('\nsetup complete.');

/** Read the initialize result from JSON or the first matching SSE event. */
async function initializeReply(response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream'))
    return response.json();

  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let pending = '';
  let bytes = 0;
  try {
    while (bytes < 64 * 1024) {
      const { done, value } = await reader.read();
      if (done) return null;
      bytes += value.byteLength;
      pending += decoder.decode(value, { stream: true });
      for (let end; (end = /\r?\n\r?\n/.exec(pending)) !== null; ) {
        const event = pending.slice(0, end.index);
        pending = pending.slice(end.index + end[0].length);
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (data) {
          const reply = JSON.parse(data);
          if (reply?.id === 1) return reply;
        }
      }
    }
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** A healthy status page alone cannot identify the MCP server. */
async function probeHub(route) {
  if (await probeHubOnce(route)) return true;
  await delay(PROBE_RETRY_DELAY_MS);
  return probeHubOnce(route);
}

async function probeHubOnce(route) {
  let session;
  try {
    const response = await fetch(route, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'setup-probe', version: '1' },
        },
      }),
      signal: AbortSignal.timeout(PROBE_BUDGET_MS),
    });
    session = response.headers.get('mcp-session-id');
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const reply = await initializeReply(response);
    return (
      reply?.jsonrpc === '2.0' &&
      reply.id === 1 &&
      !('error' in reply) &&
      typeof reply.result?.protocolVersion === 'string' &&
      reply.result.serverInfo?.name === 'node-repl'
    );
  } catch {
    return false;
  } finally {
    if (session)
      await fetch(route, {
        method: 'DELETE',
        redirect: 'error',
        headers: { 'mcp-session-id': session },
        signal: AbortSignal.timeout(900),
      })
        .then((response) => response.body?.cancel())
        .catch(() => undefined);
  }
}
