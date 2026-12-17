/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import {
  OPTIONAL_REQUEST_ID_DESCRIPTION,
  OPTIONAL_SESSION_DESCRIPTION,
  LOOKUP_REQUEST_ID_NEXT_STEP,
  REQUEST_ID_FORMAT,
  START_REQUEST_ID_NEXT_STEP,
} from '../io/field-descriptions.js';
import {
  RESPONSE_NOTICE_MARKER,
  envelopeFromReply,
  formatToolResult,
} from '../io/mcp-response.js';
import { failure, success } from '../io/response.js';
import { isRequestId } from '../io/validation.js';
import { parseSessionHandle } from './handles.js';
import type { SessionRegistry } from './registry.js';

/**
 * Reserved request metadata key a hub stamps on every call it forwards, naming
 * the front-side client the call came from. A hub must overwrite any value a
 * caller supplied; the server's stdio is private to the hub, so a value that
 * arrives here came through it.
 */
export const CLIENT_KEY_META = 'node-repl/client';

/** Tools that always require an explicit target. */
const EXPLICIT_SESSION_TOOLS = new Set([
  'session_close',
  'session_resume',
  'session_update',
]);
/** Tools whose requestId names the call being made, so one can be assigned. */
export const ASSIGNS_REQUEST_ID = new Set([
  'session_open',
  'js',
  'io_run',
  'io_pipe_accept',
  'drain_begin',
  'desktop_acquire',
  'desktop_handoff',
  'desktop_pause',
  'desktop_resume',
]);
export const LOOKUP_REQUEST_ID_TOOLS = new Set([
  'js_status',
  'js_cancel',
  'io_lookup',
]);
const EXISTING_SESSION_NEXT_STEP =
  'Use the v1. handle in your js reply or in session_list (label default). If you have no session yet, run js first.';
/** Bounds on the per-client bookkeeping; evicting forgets, it never closes. */
const MAX_CLIENTS = 256;
const MAX_REMEMBERED_REQUESTS = 1024;

type Shape = Record<string, z.ZodType>;
type ToolConfig = { inputSchema?: Shape | z.ZodObject<Shape> } & Record<
  string,
  unknown
>;
type Handler = (input: Record<string, unknown>, extra: unknown) => unknown;

interface ClientDefault {
  readonly clientKey: string;
  handle: string | null;
  opening: ReturnType<SessionRegistry['open']> | null;
  /** True once a default existed, so a replacement can say state was lost. */
  hadSession: boolean;
  /** requestId -> handle it ran on, so a retry of that ID finds its session. */
  requests: Map<string, string>;
}

interface TransportDefaults {
  readonly clients: Map<string, ClientDefault>;
  readonly defaults: Set<ClientDefault>;
  closing: Promise<void> | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The hub's client tag for one call, or '' when the caller carried none.
 * Exported so the artifact, diagnostic and lookup tools apply one rule.
 */
export function clientKeyFrom(extra: unknown): string {
  if (!isRecord(extra) || !isRecord(extra['_meta'])) return '';
  const key = extra['_meta'][CLIENT_KEY_META];
  return typeof key === 'string' && key.length > 0 && key.length <= 256
    ? key
    : '';
}

const clientKey = clientKeyFrom;

/**
 * Make the JavaScript tools work the way the original node-repl did: `js` needs
 * only `code` and `js_reset` needs nothing. A call without a session runs in
 * the caller's default session. Behind a hub that stamps CLIENT_KEY_META, each
 * front-side client gets its own default; without the key (one direct client)
 * the connection has one default. A default is opened on first use and
 * reopened when it has closed, expired or vanished, and the reply then says
 * earlier variables are gone. session_open and js assign a requestId on the
 * admission retry clock when the caller sends none. Explicit values always win,
 * and every other tool keeps its explicit arguments.
 *
 * Must be installed before any tool is registered.
 */
export function installSessionDefaults(
  server: McpServer,
  registry: SessionRegistry,
  retryTimestamp: () => number,
  cwd: string,
  /**
   * Set when the server is shared through a hub: implicit defaults then need
   * the hub's client key, and a call without one is refused, never pooled.
   */
  requireClientKey = false,
): (transport: Transport) => Promise<void> {
  const refuse = (message: string, nextStep?: string, dimension?: string) =>
    formatToolResult(
      failure(
        {
          code: 'ARGUMENT_INVALID',
          phase: 'admission',
          message,
          retryable: false,
          ...(nextStep === undefined ? {} : { nextStep }),
          ...(dimension === undefined ? {} : { dimension }),
        },
        null,
      ),
    );

  const mintRequestId = () =>
    `r1.${retryTimestamp()}.${randomBytes(16).toString('hex')}`;

  const transports = new WeakMap<Transport, TransportDefaults>();
  const transportDefaults = (transport: Transport): TransportDefaults => {
    let scope = transports.get(transport);
    if (scope === undefined) {
      scope = { clients: new Map(), defaults: new Set(), closing: null };
      transports.set(transport, scope);
    }
    return scope;
  };
  const stateFor = (
    { clients }: TransportDefaults,
    key: string,
  ): ClientDefault => {
    let state = clients.get(key);
    if (state !== undefined) {
      // Most recently used last, so eviction drops the stalest client.
      clients.delete(key);
      clients.set(key, state);
      return state;
    }
    state = {
      clientKey: key,
      handle: null,
      opening: null,
      hadSession: false,
      requests: new Map(),
    };
    clients.set(key, state);
    if (clients.size > MAX_CLIENTS) {
      const oldest = clients.keys().next().value;
      if (oldest !== undefined) clients.delete(oldest);
    }
    return state;
  };

  const liveDefault = (
    { defaults }: TransportDefaults,
    state: ClientDefault,
  ): string | null => {
    if (state.handle === null) return null;
    const current = registry.liveDescriptor(state.handle);
    if (current === null) {
      state.handle = null;
      defaults.delete(state);
      return null;
    }
    state.handle = current.handle;
    return current.handle;
  };

  const openDefault = async (
    scope: TransportDefaults,
    state: ClientDefault,
  ): Promise<
    | { ok: true; handle: string; replaced: boolean }
    | { ok: false; result: CallToolResult }
  > => {
    const live = liveDefault(scope, state);
    if (live !== null) return { ok: true, handle: live, replaced: false };
    const replaced = state.hadSession;
    // Concurrent first calls from one client share one open.
    for (const prior of scope.defaults) {
      if (prior.opening === null) liveDefault(scope, prior);
    }
    scope.defaults.add(state);
    state.opening ??= registry
      .open(
        { requestId: mintRequestId(), cwd, label: 'default' },
        { clientKey: state.clientKey, implicit: true },
      )
      .finally(() => {
        state.opening = null;
      });
    const opened = await state.opening;
    if (!opened.ok) {
      scope.defaults.delete(state);
      return {
        ok: false,
        result: formatToolResult(failure(opened.error, null)),
      };
    }
    state.handle = opened.result.handle;
    state.hadSession = true;
    return { ok: true, handle: opened.result.handle, replaced };
  };

  const remember = (
    state: ClientDefault,
    requestId: string,
    handle: string,
  ) => {
    state.requests.delete(requestId);
    state.requests.set(requestId, handle);
    if (state.requests.size > MAX_REMEMBERED_REQUESTS) {
      const oldest = state.requests.keys().next().value;
      if (oldest !== undefined) state.requests.delete(oldest);
    }
  };

  const withNotice = (result: unknown, notice: string): unknown => {
    if (!isRecord(result) || !Array.isArray(result['content'])) return result;
    return {
      ...result,
      content: [
        {
          type: 'text',
          text: notice,
          // Marked so a reader rebuilding the reply knows this is a notice,
          // never cell output.
          _meta: { [RESPONSE_NOTICE_MARKER]: true },
        },
        ...result['content'],
      ],
    };
  };

  const register = server.registerTool.bind(server) as (
    name: string,
    config: ToolConfig,
    handler: Handler,
  ) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (
    name,
    config,
    handler,
  ) => {
    const schema = config.inputSchema;
    const objectSchema =
      schema instanceof z.ZodObject ? schema : z.object(schema ?? {});
    const shape = objectSchema.shape;
    const required = (field: string) =>
      field in shape && !shape[field]!.safeParse(undefined).success;
    const fillSession =
      !EXPLICIT_SESSION_TOOLS.has(name) && required('session');
    const fillRequestId = ASSIGNS_REQUEST_ID.has(name) && required('requestId');
    const fillCwd = name === 'session_open' && required('cwd');
    // Every tool that names a session is wrapped, even when nothing is filled:
    // the wrapper is the one place that knows the caller's tag.
    const bearsSession =
      'session' in shape ||
      (name === 'desktop_handoff' && 'toSession' in shape);
    const lookupRequestId = LOOKUP_REQUEST_ID_TOOLS.has(name);
    if (
      !fillSession &&
      !fillRequestId &&
      !fillCwd &&
      !bearsSession &&
      !lookupRequestId
    )
      return register(
        name,
        { ...config, inputSchema: objectSchema.strict() },
        handler,
      );

    const nextShape: Shape = { ...shape };
    if (fillSession)
      nextShape['session'] = shape['session']!.optional().describe(
        name === 'js_reset'
          ? 'Optional. Omit it to reset your default session, or pass a handle from session_open to reset that session.'
          : OPTIONAL_SESSION_DESCRIPTION,
      );
    if (fillCwd)
      nextShape['cwd'] = shape['cwd']!.optional().describe(
        'Optional working directory. Defaults to the server working directory.',
      );
    if (fillRequestId)
      nextShape['requestId'] = shape['requestId']!.optional().describe(
        OPTIONAL_REQUEST_ID_DESCRIPTION,
      );
    if (name === 'js' && 'timeout_ms' in shape && !('timeoutMs' in shape))
      nextShape['timeoutMs'] = shape['timeout_ms']!.describe(
        'Same as timeout_ms.',
      );
    const nextConfig: ToolConfig = {
      ...config,
      inputSchema: objectSchema.extend(nextShape).strict(),
    };
    // Calls that omit the ID or the session are not safely repeatable.
    if (fillSession || fillRequestId)
      nextConfig['annotations'] = {
        ...(isRecord(config['annotations']) ? config['annotations'] : {}),
        idempotentHint: false,
      };

    return register(name, nextConfig, async (input, extra) => {
      const filled: Record<string, unknown> = { ...input };
      if (fillCwd && filled['cwd'] === undefined) filled['cwd'] = cwd;
      const key = clientKey(extra);
      // These tools validate exact offsets before any session lookup.
      if (
        bearsSession &&
        !['io_read', 'io_write', 'io_close_stdin'].includes(name)
      ) {
        for (const field of ['session', 'toSession']) {
          const given = filled[field];
          if (typeof given === 'string' && parseSessionHandle(given) === null)
            return refuse(
              'That session value is not a handle from session_open, js, or session_list.',
              field === 'session' && fillSession
                ? 'Leave session out to use your default. ' +
                    EXISTING_SESSION_NEXT_STEP
                : EXISTING_SESSION_NEXT_STEP,
              field,
            );
        }
      }
      const givenRequestId = filled['requestId'];
      if (
        (fillRequestId || lookupRequestId) &&
        givenRequestId !== undefined &&
        !isRequestId(givenRequestId)
      )
        return refuse(
          REQUEST_ID_FORMAT,
          fillRequestId
            ? START_REQUEST_ID_NEXT_STEP
            : LOOKUP_REQUEST_ID_NEXT_STEP,
          'requestId',
        );
      const assignedId =
        fillRequestId && givenRequestId === undefined ? mintRequestId() : null;
      if (assignedId !== null) filled['requestId'] = assignedId;
      const invoke = async () => {
        const result = await handler(filled, extra);
        if (assignedId === null || name === 'js') return result;
        // The tool's own payload may already include this ID. The notice is
        // needed for shapes such as session_open and desktop_pause.
        const envelope = envelopeFromReply(result);
        const payloads =
          envelope?.ok === true
            ? [
                envelope.result,
                ...(isRecord(envelope.result)
                  ? [envelope.result['operation'], envelope.result['status']]
                  : []),
              ]
            : [envelope?.operation, envelope?.status, envelope?.error];
        if (
          payloads.some(
            (payload) =>
              isRecord(payload) && payload['requestId'] === assignedId,
          )
        )
          return result;
        return withNotice(result, `Assigned requestId: ${assignedId}`);
      };
      // One owner gate for every session-bearing tool, before any handler can
      // touch the session. A foreign handle answers exactly as an unknown one
      // does, so a caller cannot learn that the session exists.
      // Every handle a tool names is gated: session and toSession together, so
      // a handoff cannot name a target the caller may not see.
      const gateHandles = [filled['session'], filled['toSession']].filter(
        (value): value is string => typeof value === 'string',
      );
      // An explicit operator call skips the owner gate: the registry applies
      // its own rule (refuse while busy or recently active) and marks the
      // result. Nothing else can reach another client's session.
      const operatorCall =
        name === 'session_close' && filled['operator'] === true;
      if (!operatorCall)
        for (const handle of gateHandles)
          if (!registry.handleVisibleTo(handle, key)) {
            // Same path as an unknown handle: substitute an absent one and let
            // the tool answer with its own words, after its own validation.
            const absent = registry.absentHandle();
            if (filled['session'] === handle) filled['session'] = absent;
            if (filled['toSession'] === handle) filled['toSession'] = absent;
          }
      // An explicitly supplied value is never replaced or dropped: a wrong
      // session could run code in the wrong workspace, and a swapped ID could
      // run a lost-reply retry twice. Malformed values fail before any effect,
      // saying exactly what to send instead.
      if (name === 'js') {
        // Accept the camelCase spelling of the timeout as well.
        if (
          filled['timeout_ms'] === undefined &&
          typeof filled['timeoutMs'] === 'number'
        )
          filled['timeout_ms'] = filled['timeoutMs'];
        delete filled['timeoutMs'];
      }

      // The SDK has one active transport and aborts its handlers at close.
      // A delayed handler from the old connection cannot claim the new one.
      const transport = server.server.transport;
      const signal = isRecord(extra) ? extra['signal'] : undefined;
      const scope =
        transport === undefined ||
        (signal instanceof AbortSignal && signal.aborted)
          ? null
          : transportDefaults(transport);

      if (!fillSession || filled['session'] !== undefined) {
        const explicitId =
          typeof givenRequestId === 'string' ? givenRequestId : null;
        const result = await invoke();
        // An explicit js call on a named session is remembered too, so a later
        // retry of the same ID with session left out finds where it ran.
        if (
          name === 'js' &&
          scope !== null &&
          explicitId !== null &&
          typeof filled['session'] === 'string' &&
          (await registry.ownsRetainedEvaluation(
            explicitId,
            filled['session'],
          )) === true &&
          scope.closing === null
        )
          remember(stateFor(scope, key), explicitId, filled['session']);
        return result;
      }

      if (key === '' && requireClientKey)
        return refuse(
          'This hub did not identify your client, so there is no default session for you.',
          'Use session_list to find a handle, or ask the operator to enable client keys on the hub.',
          'session',
        );
      if (scope === null || scope.closing !== null)
        return refuse(
          'This connection has closed. Reconnect before starting work.',
        );
      const state = stateFor(scope, key);
      if (name === 'js_reset') {
        const live = liveDefault(scope, state);
        // Nothing to reset: never open a session just to reset it.
        if (live === null)
          return formatToolResult(
            success({
              reset: false,
              message:
                'There is no default session yet, so there is nothing to reset.',
            }),
          );
        filled['session'] = live;
        return handler(filled, extra);
      }

      if (name !== 'js') {
        const live = liveDefault(scope, state);
        if (live === null)
          return refuse(
            'You have no open default session.',
            EXISTING_SESSION_NEXT_STEP,
            'session',
          );
        filled['session'] = live;
        return invoke();
      }

      // js. A retry of an explicit requestId runs against the session it was
      // first admitted on, so the retained result can be returned.
      const givenId =
        typeof givenRequestId === 'string' ? givenRequestId : null;
      const remembered =
        givenId === null ? undefined : state.requests.get(givenId);
      let notice: string | null = null;
      if (remembered !== undefined) {
        filled['session'] = remembered;
      } else {
        const resolved = await openDefault(scope, state);
        if (!resolved.ok) return resolved.result;
        if (scope.closing !== null)
          return refuse(
            'This connection has closed. Reconnect before starting work.',
          );
        filled['session'] = resolved.handle;
        if (resolved.replaced)
          notice =
            'Started a new default session: the previous one had ended, so its variables are gone.';
      }
      const requestId = filled['requestId'] as string;
      const result = await handler(filled, extra);
      // Pin the ID to the session it ran on only when admission durably holds
      // it for that very session (never another client's colliding ID): that covers a cell that threw, or was withdrawn or timed out after
      // admission, and excludes a call refused before admission.
      const envelope = envelopeFromReply(result);
      if (
        (await registry.ownsRetainedEvaluation(
          requestId,
          filled['session'] as string,
        )) === true &&
        scope.closing === null
      )
        remember(state, requestId, filled['session'] as string);
      if (
        remembered !== undefined &&
        isRecord(envelope) &&
        envelope['ok'] === false &&
        isRecord(envelope['error']) &&
        envelope['error']['code'] === 'SESSION_GENERATION_STALE'
      )
        notice =
          'This requestId was already admitted, on a session that has since been reset, so it was not run again. io_lookup with this requestId shows what happened to it.';
      return notice === null ? result : withNotice(result, notice);
    });
  };
  return (transport) => {
    const scope = transportDefaults(transport);
    return (scope.closing ??= (async () => {
      await Promise.allSettled(
        [...scope.defaults].map(async (state) => {
          const pending = await state.opening;
          const handle =
            pending?.ok === true
              ? pending.result.handle
              : liveDefault(scope, state);
          if (handle !== null) {
            const result = await registry.closeImplicit(
              handle,
              state.clientKey,
            );
            if (result !== null && !result.ok)
              console.warn(
                `[node-repl] Implicit session cleanup failed (${result.error.code}).`,
              );
          }
        }),
      );
      scope.defaults.clear();
      scope.clients.clear();
    })());
  };
}
