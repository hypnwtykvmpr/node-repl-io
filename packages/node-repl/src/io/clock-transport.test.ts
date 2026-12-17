import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import * as response from './response.js';
import { formatToolResult } from './mcp-response.js';
import {
  MAX_DISPATCH_CONTEXTS,
  ResponseClockTransport,
  stampReply,
} from './clock-transport.js';
import type { DiagnosticErrorFact, DiagnosticOwnerTag } from './diagnostics.js';
import type { JsResult } from './types.js';
import { RESPONSE_METADATA_MARKER, envelopeFromReply } from './mcp-response.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('experimental reply formatting', () => {
  it('renders JS output and image data once, while retaining the canonical payload', () => {
    const result: JsResult = {
      requestId: 'request',
      executionId: 'execution',
      sessionId: 'session',
      generation: 1,
      terminal: 'succeeded',
      text: 'unique payload',
      images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }],
      artifacts: [],
      operations: [],
      truncated: false,
      durationMs: 5,
      stdoutBytes: 14,
      stderrBytes: 0,
    };
    const envelope = response.success(result);
    const formatted = formatToolResult(envelope);
    expect(envelopeFromReply(formatted)).toEqual(envelope);
    expect(formatted.content.filter((block) => block.type === 'image')).toEqual(
      [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
    );
    const text = formatted.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text.match(/unique payload/g)).toHaveLength(1);
    expect(text).not.toContain('aW1hZ2U=');
  });

  it('samples one fresh emission clock for cached replies without changing execution data', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const result = {
      startedAt: '2025-12-31T23:59:00Z',
      durationMs: 123,
    };
    const envelope = response.success(result);
    const message: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: formatToolResult(envelope),
    };
    const sample = vi.spyOn(response, 'responseMetadata');
    vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
    const first = stampReply(message);
    expect(sample).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-01-01T00:02:00Z'));
    const second = stampReply(message);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({
      result: {
        _meta: {
          response: { serverTime: '2026-01-01T00:01:00.000Z' },
        },
      },
    });
    expect(second).toMatchObject({
      result: {
        _meta: {
          response: { serverTime: '2026-01-01T00:02:00.000Z' },
        },
      },
    });
    // The envelope's own response inside the metadata block is re-stamped too.
    for (const [stamped, time] of [
      [first, '2026-01-01T00:01:00.000Z'],
      [second, '2026-01-01T00:02:00.000Z'],
    ] as const) {
      const envelopeFromStamped = envelopeFromReply(
        'result' in stamped ? stamped.result : null,
      );
      expect(envelopeFromStamped?.response.serverTime).toBe(time);
      // Execution data is untouched by the fresh sample.
      expect(
        envelopeFromStamped?.ok === true ? envelopeFromStamped.result : null,
      ).toEqual(result);
    }
    expect(envelope.response.serverTime).toBe('2026-01-01T00:00:00.000Z');
  });

  it('preserves protocol errors and notifications and adds canonical SDK failure metadata', () => {
    const protocol: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32601, message: 'Method not found', data: 17 },
    };
    expect(stampReply(protocol)).toMatchObject({
      error: {
        code: -32601,
        message: 'Method not found',
        data: { detail: 17, response: { serverTime: expect.any(String) } },
      },
    });
    const notification: JSONRPCMessage = {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {},
    };
    expect(stampReply(notification)).toBe(notification);
    const sdk: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 6,
      result: {
        content: [{ type: 'text', text: 'Invalid arguments' }],
        isError: true,
      },
    };
    const stamped = stampReply(sdk);
    expect(stamped).toMatchObject({
      result: {
        structuredContent: {
          ok: false,
          error: { message: 'Invalid arguments', certainty: 'uncertain' },
        },
        content: [
          { type: 'text', text: 'Invalid arguments' },
          {
            type: 'text',
            text: expect.stringContaining('"code":"INTERNAL"'),
          },
          { type: 'text', text: expect.stringContaining('Time: ') },
        ],
      },
    });
    // The fallback envelope also travels as text, so a content-only client
    // sees every field it carries.
    const fallback = envelopeFromReply(
      'result' in stamped ? stamped.result : null,
    );
    expect(fallback).toMatchObject({
      ok: false,
      error: {
        code: 'INTERNAL',
        phase: 'admission',
        message: 'Invalid arguments',
        retryable: false,
        certainty: 'uncertain',
      },
    });
    expect(fallback?.response.serverTime).toBe(
      (
        stamped as unknown as {
          result: { _meta: { response: { serverTime: string } } };
        }
      ).result._meta.response.serverTime,
    );
  });

  it('uses the emission clock in capabilities without leaving an older clock in human text', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const envelope = response.success({
      serverTime: '2026-01-01T00:00:00.000Z',
      retryTimestamp: 1,
      capabilities: {},
    });
    const formatted = formatToolResult(envelope);
    vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
    const stamped = stampReply({ jsonrpc: '2.0', id: 1, result: formatted });
    // Both carriers of the clock describe the emission, not the sample that
    // built the payload.
    expect(stamped).toMatchObject({
      result: {
        _meta: { response: { serverTime: '2026-01-01T00:01:00.000Z' } },
      },
    });
    expect(
      envelopeFromReply('result' in stamped ? stamped.result : null)?.response
        .serverTime,
    ).toBe('2026-01-01T00:01:00.000Z');
    expect(
      JSON.stringify('result' in stamped ? stamped.result['content'] : null),
    ).not.toContain('00:00:00');
  });
});

describe('dispatch boundary observer', () => {
  interface Harness {
    readonly transport: ResponseClockTransport;
    readonly sent: JSONRPCMessage[];
    readonly inner: Transport;
  }
  function observerHarness(
    selectOwner: (request: JSONRPCMessage) => DiagnosticOwnerTag | null,
    onBoundary: (fact: DiagnosticErrorFact) => void,
    validateInput?: (
      tool: string,
      args: Record<string, unknown>,
    ) => { message: string; dimension: string | null } | null,
    evaluationQuota?: number,
  ): Harness {
    const sent: JSONRPCMessage[] = [];
    const inner = {
      send: async (message: JSONRPCMessage) => {
        sent.push(message);
      },
      start: async () => undefined,
      close: async () => undefined,
    } as unknown as Transport;
    const transport = new ResponseClockTransport(inner, {
      selectOwner,
      onBoundary,
      ...(validateInput === undefined ? {} : { validateInput }),
      ...(evaluationQuota === undefined ? {} : { evaluationQuota }),
    });
    return { transport, sent, inner };
  }
  const owner = (
    sessionId: string,
    generation: number,
  ): DiagnosticOwnerTag => ({
    sessionId,
    generation,
  });
  const selectFromArguments = (
    request: JSONRPCMessage,
  ): DiagnosticOwnerTag | null => {
    const value = (
      request as unknown as {
        params?: { arguments?: { session?: unknown } };
      }
    ).params?.arguments?.session;
    if (value === 'H1') return owner('s-one', 1);
    if (value === 'H2') return owner('s-two', 2);
    return null;
  };
  const toolCall = (id: string | number, session: string) =>
    ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'unknown-tool', arguments: { session } },
    }) as JSONRPCMessage;
  const sdkFailure = (id: string | number) =>
    ({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: 'Tool unknown-tool not found' }],
        isError: true,
      },
    }) as JSONRPCMessage;
  const structured = (id: string | number, ok: boolean) =>
    ({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: ok ? 'done' : 'retained failure' }],
        isError: !ok,
        structuredContent: {
          ok,
          response: { serverTime: '2026-01-01T00:00:00.000Z' },
          ...(ok ? { result: {} } : {}),
        },
      },
    }) as JSONRPCMessage;
  const deliver = (inner: Transport, request: JSONRPCMessage) => {
    const receive = inner.onmessage as unknown as
      | ((message: JSONRPCMessage) => void)
      | undefined;
    receive?.(request);
  };

  it('observes one raw text-only SDK failure with the selected owner', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, sent, inner } = observerHarness(
      selectFromArguments,
      (fact) => facts.push(fact),
    );
    await transport.start();
    deliver(inner, toolCall(1, 'H1'));
    await transport.send(sdkFailure(1));
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      code: 'INTERNAL',
      phase: 'admission',
      certainty: 'uncertain',
      owner: { sessionId: 's-one', generation: 1 },
    });
    expect(facts[0].requestId).toBeUndefined();
    expect(facts[0].operationId).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it('stays silent for structured success and retained failure results', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, inner } = observerHarness(selectFromArguments, (fact) =>
      facts.push(fact),
    );
    await transport.start();
    deliver(inner, toolCall(2, 'H1'));
    await transport.send(structured(2, false));
    deliver(inner, toolCall(3, 'H1'));
    await transport.send(structured(3, true));
    expect(facts).toEqual([]);
  });

  it('keeps numeric and string RPC ids distinct', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, inner } = observerHarness(selectFromArguments, (fact) =>
      facts.push(fact),
    );
    await transport.start();
    deliver(inner, toolCall(4, 'H1'));
    deliver(inner, toolCall('4', 'H2'));
    await transport.send(sdkFailure(4));
    await transport.send(sdkFailure('4'));
    expect(facts.map((fact) => fact.owner)).toEqual([
      { sessionId: 's-one', generation: 1 },
      { sessionId: 's-two', generation: 2 },
    ]);
  });

  it('keeps a dispatch owner when an outgoing request reuses its id', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, sent, inner } = observerHarness(
      selectFromArguments,
      (fact) => facts.push(fact),
    );
    await transport.start();
    deliver(inner, toolCall(9, 'H1'));
    await transport.send({
      jsonrpc: '2.0',
      id: 9,
      method: 'roots/list',
      params: {},
    } as JSONRPCMessage);
    await transport.send(sdkFailure(9));
    expect(facts).toHaveLength(1);
    expect(facts[0].owner).toEqual({ sessionId: 's-one', generation: 1 });
    expect(sent).toHaveLength(2);
  });

  it('emits an unscoped fact when the selector refuses a foreign handle', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, inner } = observerHarness(selectFromArguments, (fact) =>
      facts.push(fact),
    );
    await transport.start();
    deliver(inner, toolCall(5, 'FOREIGN'));
    await transport.send(sdkFailure(5));
    expect(facts).toHaveLength(1);
    expect(facts[0].owner).toBeUndefined();
  });

  it('emits an unscoped occurrence after bounded context eviction and close cleanup', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, inner } = observerHarness(selectFromArguments, (fact) =>
      facts.push(fact),
    );
    await transport.start();
    for (let index = 0; index < MAX_DISPATCH_CONTEXTS + 1; index += 1)
      deliver(inner, toolCall(index, index === 0 ? 'H1' : 'H2'));
    await transport.send(sdkFailure(0));
    await transport.send(sdkFailure(MAX_DISPATCH_CONTEXTS));
    expect(facts).toHaveLength(2);
    expect(facts[0].owner).toBeUndefined();
    expect(facts[1].owner).toEqual({ sessionId: 's-two', generation: 2 });

    deliver(inner, toolCall(1000, 'H1'));
    await transport.close();
    await transport.send(sdkFailure(1000));
    expect(facts).toHaveLength(3);
    expect(facts[2].owner).toBeUndefined();
  });

  it('retains owner and input context through the configured evaluation quota and control headroom', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const validateInput = vi.fn(() => ({
      message: 'Bad test input',
      dimension: 'code',
    }));
    const quota = 288;
    const { transport, inner } = observerHarness(
      selectFromArguments,
      (fact) => facts.push(fact),
      validateInput,
      quota,
    );
    await transport.start();
    for (let id = 0; id < quota + MAX_DISPATCH_CONTEXTS; id += 1)
      deliver(inner, toolCall(id, id === 0 ? 'H1' : 'H2'));
    await transport.send(sdkFailure(0));
    expect(facts).toHaveLength(1);
    expect(facts[0].owner).toEqual({ sessionId: 's-one', generation: 1 });
    expect(validateInput).toHaveBeenCalledOnce();
  });

  it('observes the exact same response object once while forwarding both sends', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, sent, inner } = observerHarness(
      selectFromArguments,
      (fact) => facts.push(fact),
    );
    await transport.start();
    deliver(inner, toolCall(6, 'H1'));
    const response = sdkFailure(6);
    await transport.send(response);
    await transport.send(response);
    expect(facts).toHaveLength(1);
    expect(sent).toHaveLength(2);
  });

  it('cannot let a throwing selector or observer change forwarding', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const throwingSelector = observerHarness(
      () => {
        throw new Error('selector failed');
      },
      (fact) => facts.push(fact),
    );
    await throwingSelector.transport.start();
    deliver(throwingSelector.inner, toolCall(7, 'H1'));
    await throwingSelector.transport.send(sdkFailure(7));
    expect(facts).toHaveLength(1);
    expect(facts[0].owner).toBeUndefined();
    expect(throwingSelector.sent).toHaveLength(1);

    const throwingObserver = observerHarness(selectFromArguments, () => {
      throw new Error('observer failed');
    });
    await throwingObserver.transport.start();
    deliver(throwingObserver.inner, toolCall(8, 'H1'));
    await expect(throwingObserver.transport.send(sdkFailure(8))).resolves.toBe(
      undefined,
    );
    expect(throwingObserver.sent).toHaveLength(1);
  });

  it('converts a bad input into exactly one ARGUMENT_INVALID occurrence and reply', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, sent, inner } = observerHarness(
      selectFromArguments,
      (fact) => facts.push(fact),
      () => ({
        message: 'io_read rejected its input at maxBytes: Expected number',
        dimension: 'maxBytes',
      }),
    );
    await transport.start();
    deliver(inner, toolCall(41, 'H1'));
    await transport.send(sdkFailure(41));
    // Exactly one boundary occurrence, built from the classified structured
    // error — diagnostics and the client reply must agree.
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      code: 'ARGUMENT_INVALID',
      phase: 'admission',
      certainty: 'proved',
      owner: { sessionId: 's-one', generation: 1 },
    });
    expect(sent).toHaveLength(1);
    const reply = sent[0] as unknown as {
      result: {
        structuredContent?: {
          ok: boolean;
          error?: { code: string; certainty: string; message: string };
        };
      };
    };
    expect(reply.result.structuredContent?.ok).toBe(false);
    expect(reply.result.structuredContent?.error?.code).toBe(
      'ARGUMENT_INVALID',
    );
    expect(reply.result.structuredContent?.error?.certainty).toBe('proved');
    expect(reply.result.structuredContent?.error?.message).toContain(
      'maxBytes',
    );
  });

  it('stays silent and unconverted for a real structured handler refusal', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, sent, inner } = observerHarness(
      selectFromArguments,
      (fact) => facts.push(fact),
      () => ({
        message: 'should never apply to a structured refusal',
        dimension: null,
      }),
    );
    await transport.start();
    deliver(inner, toolCall(42, 'H1'));
    const refusal = structured(42, false);
    await transport.send(refusal);
    // The refusal is a native structured handler result: the transport adds
    // no boundary occurrence of its own and forwards the reply unconverted.
    expect(facts).toHaveLength(0);
    expect(sent).toHaveLength(1);
    const reply = sent[0] as unknown as {
      result: { structuredContent?: { ok: boolean; error?: unknown } };
    };
    expect(reply.result.structuredContent?.ok).toBe(false);
    expect(reply.result.structuredContent?.error).toBeUndefined();
  });

  it('records one boundary fact for one failing reply, never two', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, inner } = observerHarness(selectFromArguments, (fact) =>
      facts.push(fact),
    );
    await transport.start();
    deliver(inner, toolCall(91, 'H1'));
    await transport.send(sdkFailure(91));
    expect(facts).toHaveLength(1);
  });

  it('stays silent for a reply that already carries its own envelope as text', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, inner } = observerHarness(selectFromArguments, (fact) =>
      facts.push(fact),
    );
    await transport.start();
    deliver(inner, toolCall(92, 'H1'));
    await transport.send({
      jsonrpc: '2.0',
      id: 92,
      result: {
        content: [
          { type: 'text', text: 'SESSION_UNKNOWN: no such session' },
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              response: {
                serverTime: '2026-01-01T00:00:00.000Z',
                utcOffsetMinutes: 0,
                visibleText: 'Time: 2026-01-01T00:00:00.000Z (local UTC+00:00)',
                session: null,
              },
              error: {
                code: 'SESSION_UNKNOWN',
                phase: 'admission',
                message: 'no such session',
                retryable: false,
                certainty: 'proved',
              },
            }),
            _meta: { [RESPONSE_METADATA_MARKER]: true },
          },
        ],
        isError: true,
      },
    } as JSONRPCMessage);
    expect(facts).toHaveLength(0);
  });

  it('keeps INTERNAL/uncertain for a raw failure whose input validates', async () => {
    const facts: DiagnosticErrorFact[] = [];
    const { transport, sent, inner } = observerHarness(
      selectFromArguments,
      (fact) => facts.push(fact),
      () => null,
    );
    await transport.start();
    deliver(inner, toolCall(43, 'H1'));
    await transport.send(sdkFailure(43));
    // Validation found no argument error, so the raw failure is unclassified:
    // the existing uncertain observation is preserved and no conversion is
    // invented for it.
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      code: 'INTERNAL',
      certainty: 'uncertain',
    });
    expect(sent).toHaveLength(1);
    const reply = sent[0] as unknown as {
      result: { structuredContent?: { error?: { code: string } } };
    };
    expect(reply.result.structuredContent?.error?.code).toBe('INTERNAL');
  });
});
