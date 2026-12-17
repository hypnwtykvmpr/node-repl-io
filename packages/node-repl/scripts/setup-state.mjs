/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which state root a client configuration should name.
 *
 * A machine has one default state root, and the server that already runs there
 * owns it: its journal lock, its admission ledger and its durable records are
 * that root. A second local client pointed at the same root cannot be admitted,
 * so the setup emits its own root beside the shared one instead of a config
 * that would fail on first start.
 */

import os from 'node:os';
import path from 'node:path';

/** Resolve and join with the named platform's rules, never the host's. */
function flavour(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** The same resolution the server uses when nothing is declared. */
export function defaultStateRoot(
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
) {
  if (
    typeof env['NODE_REPL_IO_STATE_DIR'] === 'string' &&
    env['NODE_REPL_IO_STATE_DIR'].length > 0
  )
    return flavour(platform).resolve(env['NODE_REPL_IO_STATE_DIR']);
  const paths = flavour(platform);
  const base =
    platform === 'win32'
      ? env['LOCALAPPDATA'] || paths.join(home, 'AppData', 'Local')
      : platform === 'darwin'
        ? paths.join(home, 'Library', 'Application Support')
        : env['XDG_STATE_HOME'] || paths.join(home, '.local', 'state');
  return paths.join(base, 'node-repl-io');
}

/**
 * Choose the root this client's configuration should carry.
 *
 * `sharedRootInUse` is true when another server already owns the default root:
 * a hub answering on the loopback port, or a journal lock in that root. An
 * explicit NODE_REPL_IO_STATE_DIR in the environment always wins, because the
 * user has already decided.
 */
export function chooseClientStateRoot({
  clientName,
  root,
  sharedRootInUse,
  env = process.env,
  platform = process.platform,
}) {
  const declared = env['NODE_REPL_IO_STATE_DIR'];
  if (typeof declared === 'string' && declared.length > 0)
    return {
      root: flavour(platform).resolve(declared),
      isolated: false,
      reason: 'declared',
    };
  if (!sharedRootInUse) return { root, isolated: false, reason: 'free' };
  return {
    root: `${root}-${clientName}`,
    isolated: true,
    reason: 'shared-root',
  };
}

/** The documented hub route this build assumes when nothing else is given. */
export const DEFAULT_HUB_URL = 'http://127.0.0.1:8790';

/**
 * Which hub URL to consider, from public documented inputs only:
 * `--hub <url>` first, then NODE_REPL_IO_HUB_URL, then the default route.
 * The URL is returned trimmed of a trailing slash so routes concatenate.
 *
 * @param {{ hubArg?: string | null, env?: Record<string, string | undefined> }} [input]
 * @returns {string}
 */
export function hubUrlFrom({ hubArg = null, env = process.env } = {}) {
  const trim = (value) => value.replace(/\/+$/, '');
  if (typeof hubArg === 'string' && hubArg.length > 0) return trim(hubArg);
  const declared = env['NODE_REPL_IO_HUB_URL'];
  if (typeof declared === 'string' && declared.length > 0)
    return trim(declared);
  return DEFAULT_HUB_URL;
}

const MCP_ROUTE = '/servers/node-repl/mcp';

/** Accept the hub base or the full route and build both transports once. */
export function hubRoutes(value) {
  const url = new URL(value);
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Use an HTTP(S) hub URL without credentials, a query or a fragment.',
    );
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  const basePath = pathname.endsWith(MCP_ROUTE)
    ? pathname.slice(0, -MCP_ROUTE.length)
    : pathname;
  const base = url.origin + basePath;
  const loopback = isLoopbackUrl(base);
  return {
    host: url.host,
    mcp: base + MCP_ROUTE,
    sse: base + '/servers/node-repl/sse',
    loopback,
    cleartext: url.protocol === 'http:' && !loopback,
  };
}

/** True when that URL addresses this machine's own loopback. */
export function isLoopbackUrl(url) {
  try {
    const host = new URL(url).hostname;
    return (
      /^127\.(\d+\.){2}\d+$/.test(host) ||
      host === 'localhost' ||
      host === '[::1]'
    );
  } catch {
    return false;
  }
}

/**
 * A clear refusal when both a shared hub and a local server are asked for. The
 * two are different answers to the same question, so setup says so instead of
 * picking one silently.
 *
 * @param {{ hubArg?: string | null, wantsLocal?: boolean }} input
 * @returns {string | null}
 */
export function localHubConflict({ hubArg = null, wantsLocal = false } = {}) {
  if (!wantsLocal || typeof hubArg !== 'string' || hubArg.length === 0)
    return null;
  return '--hub and --local ask for different things: --hub points this client at a shared server, --local starts one of its own. Pass one.';
}

/**
 * The shape setup should print.
 *
 * The owner's rule is one node-repl server per machine with every agent using
 * it, so a live hub is the answer unless the user asks for a local server.
 * `hubServing` is always the probe result, local server or not: it is what
 * tells a local server whether the machine's server already owns the default
 * root. Isolation applies only to a loopback hub, because a remote hub does not
 * own this machine's root.
 */
export function chooseSetupShape({
  clientName,
  hubServing,
  hubIsLoopback,
  wantsLocal,
  hubRequested = false,
  env = process.env,
  platform = process.platform,
  defaultRoot,
}) {
  // A hub the operator named with --hub or NODE_REPL_IO_HUB_URL is still the
  // answer when the probe could not reach it: setup must not replace a stated
  // route with a local server behind their back. The shape carries `unverified`
  // so the caller can report exactly what happened and print the ways out.
  if (!wantsLocal && hubServing) return { kind: 'hub' };
  if (!wantsLocal && hubRequested) return { kind: 'hub', unverified: true };
  const choice = chooseClientStateRoot({
    clientName,
    root: defaultRoot,
    sharedRootInUse: hubServing && hubIsLoopback,
    env,
    platform,
  });
  if (choice.isolated)
    return { kind: 'local-isolated', root: choice.root, reason: choice.reason };
  return {
    kind: 'local',
    reason: choice.reason,
    ...(choice.reason === 'declared' ? { declaredRoot: choice.root } : {}),
  };
}

/**
 * The `env` object a local stdio entry should carry. An isolated choice names
 * its own root; a declared root is written into the entry explicitly so the
 * client does not depend on its own environment; anything else leaves the
 * server to resolve its default.
 *
 * @param {{ isolated?: boolean, root?: string }} stateChoice
 * @param {Record<string, string>} [baseEnv]
 * @param {string | null} [declaredRoot]
 */
export function stdioEnvFor(stateChoice, baseEnv = {}, declaredRoot = null) {
  const env = { ...baseEnv };
  if (stateChoice.isolated === true && typeof stateChoice.root === 'string')
    env['NODE_REPL_IO_STATE_DIR'] = stateChoice.root;
  else if (typeof declaredRoot === 'string' && declaredRoot.length > 0)
    env['NODE_REPL_IO_STATE_DIR'] = declaredRoot;
  return env;
}
