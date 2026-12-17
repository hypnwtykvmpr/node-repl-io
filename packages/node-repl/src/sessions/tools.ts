/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { formatToolResult } from '../io/mcp-response.js';
import { failure, success } from '../io/response.js';
import type { SessionDescriptor, ToolResult } from '../io/types.js';
import { clientKeyFrom } from './defaults.js';
import type { SessionRegistry, SessionResult } from './registry.js';
import { summarizeSession } from './summary.js';
import type { SummarizedSession } from './summary.js';
import {
  SESSION_HANDLE_DESCRIPTION,
  REQUEST_ID_DESCRIPTION,
  LOOKUP_REQUEST_ID_DESCRIPTION,
  SESSION_LABEL_DESCRIPTION,
  ENV_PATCH_DESCRIPTION,
  BYTE_CURSOR_DESCRIPTION,
  LIST_CLOSED_DESCRIPTION,
  SESSION_CWD_DESCRIPTION,
  JS_CODE_DESCRIPTION,
  JS_TIMEOUT_DESCRIPTION,
  JS_TITLE_DESCRIPTION,
  JS_QUEUE_TIMEOUT_DESCRIPTION,
} from '../io/field-descriptions.js';

export type SessionRespond = <T>(
  result: SessionResult<T>,
  session: SessionDescriptor | null,
) => ToolResult<T>;

export interface SessionToolOptions {
  registry: SessionRegistry;
  /** Common fresh-response adapter supplied by the coordinator. */
  respond?: SessionRespond;
  /**
   * Shared MCP renderer. Production uses `formatToolResult`; tests inject a
   * silent renderer so they can assert transport behaviour without payloads.
   */
  render?: (envelope: ToolResult<unknown>) => CallToolResult;
}

const GRACE_NOTE =
  'Pass the returned descriptor.handle unchanged. Reset, resume and list return handles for the descriptor generation; retain identity fields for diagnostics.';

function defaultRespond<T>(
  result: SessionResult<T>,
  session: SessionDescriptor | null,
): ToolResult<T> {
  return result.ok
    ? success(result.result, session)
    : failure(result.error, session);
}

/**
 * Replace a descriptor in a reply with its compact summary. The full capability
 * set and limit table stay available through io_capabilities.
 */
function withSessionSummary<T extends SessionDescriptor>(
  result: ToolResult<T>,
): ToolResult<SummarizedSession> {
  return result.ok
    ? { ...result, result: summarizeSession(result.result) }
    : result;
}

/**
 * Register the experimental session and JavaScript tools on a dedicated server.
 * The legacy tool list is untouched: this function is only called by the
 * experimental entry point.
 */
export function registerSessionTools(
  server: McpServer,
  options: SessionToolOptions,
): void {
  const respond = options.respond ?? defaultRespond;
  const render = options.render ?? formatToolResult;
  const { registry } = options;
  const metadata = (handle: string) => registry.describe(handle);

  server.registerTool(
    'session_open',
    {
      title: 'Open a JavaScript session',
      description: `Open an additional, separate persistent JavaScript session and return its handle. js works without one; use this only when you want state kept apart from your default session. ${GRACE_NOTE}`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        requestId: z.string().min(1).describe(REQUEST_ID_DESCRIPTION),
        cwd: z.string().min(1),
        label: z
          .string()
          .min(1)
          .max(80)
          .optional()
          .describe(SESSION_LABEL_DESCRIPTION),
        envPatch: z
          .record(z.string(), z.string().nullable())
          .optional()
          .describe(ENV_PATCH_DESCRIPTION),
      },
    },
    async (
      { requestId, cwd, label, envPatch },
      extra,
    ): Promise<CallToolResult> => {
      const result = await registry.open(
        {
          requestId,
          cwd,
          ...(label === undefined ? {} : { label }),
          ...(envPatch === undefined ? {} : { envPatch }),
        },
        { clientKey: clientKeyFrom(extra) },
      );
      return render(
        withSessionSummary(respond(result, result.ok ? result.result : null)),
      );
    },
  );

  server.registerTool(
    'session_list',
    {
      title: 'List JavaScript sessions',
      description:
        "List your own sessions for this installation, plus how many slots other clients hold. Another client's session is not shown and its handle reads as unknown; an operator can see every client with allClients: true.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        cursor: z.string().optional().describe(BYTE_CURSOR_DESCRIPTION),
        includeClosed: z.boolean().optional().describe(LIST_CLOSED_DESCRIPTION),
        allClients: z
          .boolean()
          .optional()
          .describe(
            "Operator only. List every client's sessions and see who owns each one. For a row marked owner: other, use its handle with session_close and operator: true. A session must be idle for 10 minutes with no active work to be reclaimed.",
          ),
      },
    },
    async (input, extra): Promise<CallToolResult> => {
      const { cursor, includeClosed, allClients } = input as {
        cursor?: string;
        includeClosed?: boolean;
        allClients?: boolean;
      };
      const clientKey = clientKeyFrom(extra);
      const result = await registry.list({
        ...(cursor === undefined ? {} : { cursor }),
        ...(includeClosed === undefined ? {} : { includeClosed }),
        ...(allClients === undefined ? {} : { allClients }),
        ...(typeof clientKey === 'string' ? { clientKey } : {}),
      });
      return render(respond(result, null));
    },
  );

  server.registerTool(
    'session_resume',
    {
      title: 'Resume a session handle',
      description: 'Re-attach an unexpired session handle.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        session: z.string().min(1).describe(SESSION_HANDLE_DESCRIPTION),
      },
    },
    async ({ session }): Promise<CallToolResult> => {
      const result = await registry.resume(session);
      // A successful call returns the descriptor it produced. A failure has no
      // returned descriptor, so it reports the recorded version it observed.
      return render(
        respond(result, result.ok ? result.result : metadata(session)),
      );
    },
  );

  server.registerTool(
    'session_update',
    {
      title: 'Update session configuration',
      description:
        'Change the cwd or environment snapshot used by later starts, including the next js evaluation. Running work keeps the state it started with.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        session: z.string().min(1).describe(SESSION_HANDLE_DESCRIPTION),
        cwd: z.string().min(1).optional().describe(SESSION_CWD_DESCRIPTION),
        envPatch: z
          .record(z.string(), z.string().nullable())
          .optional()
          .describe(ENV_PATCH_DESCRIPTION),
      },
    },
    async ({ session, cwd, envPatch }): Promise<CallToolResult> => {
      const result = await registry.update(session, {
        ...(cwd === undefined ? {} : { cwd }),
        ...(envPatch === undefined ? {} : { envPatch }),
      });
      return render(
        respond(result, result.ok ? result.result : metadata(session)),
      );
    },
  );

  server.registerTool(
    'session_close',
    {
      title: 'Close a session',
      description:
        "Stop further execution and report cleanup; completed artifacts stay readable. Closes a session your client owns. A handle from another client reads as unknown; an operator can close another client's idle session with operator: true, which refuses a session with active work or activity in the last 10 minutes.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        session: z.string().min(1).describe(SESSION_HANDLE_DESCRIPTION),
        operator: z
          .boolean()
          .optional()
          .describe(
            "Operator only: close another client's idle session. Refused while that session has active work or was active in the last 10 minutes. The reply names the closure as an operator action.",
          ),
      },
    },
    async (input, extra): Promise<CallToolResult> => {
      const { session, operator } = input as {
        session: string;
        operator?: boolean;
      };
      const clientKey = clientKeyFrom(extra);
      const result = await registry.close(session, {
        ...(typeof clientKey === 'string' ? { clientKey } : {}),
        ...(operator === undefined ? {} : { operator }),
      });
      return render(respond(result, metadata(session)));
    },
  );

  server.registerTool(
    'js',
    {
      title: 'JavaScript',
      description:
        'Run JavaScript in a persistent Node.js session. Only code is required: variables, functions and loaded modules stay available to later calls. Use console.log() or nodeRepl.write() for output, because a bare expression prints nothing. The first call runs your code and returns its output before the Computer Use guide. Top-level await and images are supported.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        session: z.string().min(1).describe(SESSION_HANDLE_DESCRIPTION),
        requestId: z.string().min(1).describe(REQUEST_ID_DESCRIPTION),
        code: z.string().min(1).describe(JS_CODE_DESCRIPTION),
        timeout_ms: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(JS_TIMEOUT_DESCRIPTION),
        title: z
          .string()
          .min(1)
          .max(80)
          .optional()
          .describe(JS_TITLE_DESCRIPTION),
        queueTimeoutMs: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(JS_QUEUE_TIMEOUT_DESCRIPTION),
      },
    },
    async (
      { session, requestId, code, timeout_ms, title, queueTimeoutMs },
      extra?: { signal?: AbortSignal },
    ): Promise<CallToolResult> => {
      const result = await registry.execute(
        session,
        {
          requestId,
          code,
          ...(timeout_ms === undefined ? {} : { timeoutMs: timeout_ms }),
          ...(title === undefined ? {} : { title }),
          ...(queueTimeoutMs === undefined ? {} : { queueTimeoutMs }),
        },
        extra?.signal,
      );
      return render(respond(result, metadata(session)));
    },
  );

  server.registerTool(
    'js_reset',
    {
      title: 'Reset a session',
      description:
        'Discard all variables and start a fresh kernel. Without a session, this resets your default session; other sessions are untouched.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        session: z.string().min(1).describe(SESSION_HANDLE_DESCRIPTION),
      },
    },
    async (
      { session },
      extra?: { signal?: AbortSignal },
    ): Promise<CallToolResult> => {
      const result = await registry.reset(session, extra?.signal);
      const toolResult = respond(result, metadata(session));
      return render(
        toolResult.ok
          ? {
              ...toolResult,
              result: {
                ...toolResult.result,
                session: summarizeSession(toolResult.result.session),
              },
            }
          : toolResult,
      );
    },
  );

  server.registerTool(
    'js_status',
    {
      title: 'Evaluation status',
      description: 'Read an evaluation snapshot while its kernel may be busy.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        session: z.string().min(1).describe(SESSION_HANDLE_DESCRIPTION),
        requestId: z.string().min(1).describe(LOOKUP_REQUEST_ID_DESCRIPTION),
      },
    },
    async ({ session, requestId }): Promise<CallToolResult> => {
      const result = await registry.status(session, requestId);
      return render(respond(result, metadata(session)));
    },
  );

  server.registerTool(
    'js_cancel',
    {
      title: 'Cancel an evaluation',
      description:
        'Withdraw a queued evaluation or request cancellation of a running one.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        session: z.string().min(1).describe(SESSION_HANDLE_DESCRIPTION),
        requestId: z.string().min(1).describe(LOOKUP_REQUEST_ID_DESCRIPTION),
      },
    },
    async ({ session, requestId }): Promise<CallToolResult> => {
      const result = await registry.cancel(session, requestId);
      return render(respond(result, metadata(session)));
    },
  );
}
