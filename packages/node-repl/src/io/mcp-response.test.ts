/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  RESPONSE_CLOCK_MARKER,
  RESPONSE_METADATA_MARKER,
  RESPONSE_NOTICE_MARKER,
  envelopeFromReply,
  formatToolResult,
} from './mcp-response.js';
import type { JsResult, ResponseMetadata, ToolResult } from './types.js';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const response: ResponseMetadata = {
  serverTime: '2026-12-06T21:00:00.000Z',
  utcOffsetMinutes: -360,
  visibleText: 'Time: 2026-12-06T21:00:00.000Z (local UTC-06:00)',
  session: {
    owner: {
      hostId: 'host-1',
      brokerInstance: 'broker-1',
      sessionId: 's-1',
      generation: 2,
    },
    state: 'open',
    expiresAt: '2026-12-06T22:00:00.000Z',
  },
};

/** Every leaf of a value, with its dotted path. */
function leaves(
  value: unknown,
  path: string[] = [],
  out: Array<[string, unknown]> = [],
): Array<[string, unknown]> {
  if (value !== null && typeof value === 'object') {
    if (Array.isArray(value)) {
      value.forEach((item, index) =>
        leaves(item, [...path, String(index)], out),
      );
    } else {
      for (const [key, item] of Object.entries(value)) {
        leaves(item, [...path, key], out);
      }
    }
    return out;
  }
  out.push([path.join('.'), value]);
  return out;
}

/** The value at a dotted path, or undefined. */
function at(root: unknown, path: string): unknown {
  let cursor: unknown = root;
  for (const key of path.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

function textBlocks(result: ReturnType<typeof formatToolResult>): string[] {
  return result.content.flatMap((block) =>
    block.type === 'text' ? [block.text] : [],
  );
}

function metadataBlock(result: ReturnType<typeof formatToolResult>) {
  const block = result.content.find(
    (item) =>
      item.type === 'text' && item._meta?.[RESPONSE_METADATA_MARKER] === true,
  );
  if (block === undefined || block.type !== 'text') {
    throw new Error('no metadata block');
  }
  return { block, value: JSON.parse(block.text) as Record<string, unknown> };
}

const jsEnvelope: ToolResult<JsResult> = {
  ok: true,
  response,
  result: {
    requestId: 'r1.1796609207825.e52407b44910ea58dac08ca5a411e888',
    executionId: 'exec-7',
    sessionId: 's-1',
    generation: 2,
    terminal: 'succeeded',
    text: 'hello from the cell',
    images: [{ mimeType: 'image/png', data: PNG }],
    artifacts: [],
    operations: [],
    truncated: false,
    durationMs: 4,
    stdoutBytes: 19,
    stderrBytes: 0,
  },
};

describe('formatToolResult metadata block', () => {
  it('carries every envelope field in content', () => {
    const result = formatToolResult(jsEnvelope);
    const texts = textBlocks(result);
    const { value: metadata } = metadataBlock(result);

    for (const [path, value] of leaves(jsEnvelope)) {
      if (path === 'result.text') {
        // The payload is a content block of its own, byte for byte.
        expect(texts).toContain(value as string);
        continue;
      }
      if (/^result\.images\.\d+\.data$/.test(path)) {
        // The bytes travel as an image block, byte for byte.
        expect(
          result.content.some(
            (block) => block.type === 'image' && block.data === value,
          ),
        ).toBe(true);
        continue;
      }
      // Everything else is in the metadata block at the same path.
      expect(at(metadata, path)).toEqual(value);
    }

    // Payload sizes and digests stay behind so a text-only reader knows them.
    expect(at(metadata, 'result.textBytes')).toBe(
      Buffer.byteLength(jsEnvelope.result.text, 'utf8'),
    );
    expect(at(metadata, 'result.images.0.bytes')).toBe(
      Buffer.from(PNG, 'base64').length,
    );
    expect(at(metadata, 'result.images.0.sha256')).toBe(
      createHash('sha256').update(Buffer.from(PNG, 'base64')).digest('hex'),
    );
    // Round trip: the reply alone rebuilds the envelope the tool returned.
    expect(envelopeFromReply(result)).toEqual(jsEnvelope);
  });

  it('carries every failure field in content', () => {
    const envelope: ToolResult<never> = {
      ok: false,
      response,
      error: {
        code: 'SESSION_GENERATION_STALE',
        phase: 'admission',
        message: 'the session generation moved',
        retryable: false,
        certainty: 'proved',
        dimension: 'sessions.maxAdmitted',
        requestId: 'r1.1.ff',
        operationId: 'op-3',
        nextStep: 'call session_open again',
      },
      status: undefined,
    };
    const result = formatToolResult(envelope);
    const { value: metadata } = metadataBlock(result);
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toBe(
      'SESSION_GENERATION_STALE: the session generation moved',
    );
    // The message and the visible time travel in the blocks in front, so the
    // metadata block carries their sizes and the reader rebuilds them.
    expect(at(metadata, 'error.message')).toBeUndefined();
    expect(at(metadata, 'error.messageBytes')).toBe(
      Buffer.byteLength(envelope.error.message),
    );
    expect(at(metadata, 'response.visibleText')).toBeUndefined();
    for (const [path, value] of leaves(envelope)) {
      if (value === null) continue;
      if (
        path === 'error.message' ||
        path === 'response.visibleText' ||
        path === 'response'
      )
        continue;
      expect(at(metadata, path)).toEqual(value);
    }
    expect(at(metadata, 'error.retryable')).toBe(false);
    expect(at(metadata, 'error.certainty')).toBe('proved');
    // Round trip: the reply alone rebuilds the exact envelope, and a reply
    // whose message no longer matches its recorded size rebuilds nothing.
    expect(envelopeFromReply(result)).toEqual(envelope);
    const tampered = {
      ...result,
      content: result.content.map((block) =>
        block.type === 'text' &&
        block.text?.startsWith('SESSION_GENERATION_STALE:')
          ? { ...block, text: `${block.text}!` }
          : block,
      ),
    };
    expect(envelopeFromReply(tampered)).toBeNull();
    // A notice a wrapper puts in front of the error text is not the message.
    const noticed = {
      ...result,
      content: [
        {
          type: 'text' as const,
          text: 'notice: the hub restarted',
          _meta: { [RESPONSE_NOTICE_MARKER]: true },
        },
        ...result.content,
      ],
    };
    expect(envelopeFromReply(noticed)).toEqual(envelope);
  });

  it('keeps the payload out of the metadata block and leaves the clock last', () => {
    const result = formatToolResult(jsEnvelope);
    const { block, value } = metadataBlock(result);
    expect(block.text).not.toContain(PNG);
    expect(block.text).not.toContain(jsEnvelope.result.text);
    expect(value['ok']).toBe(true);
    const kinds = result.content.map((item) =>
      item.type === 'text' && item._meta?.[RESPONSE_CLOCK_MARKER] === true
        ? 'clock'
        : item.type === 'text' &&
            item._meta?.[RESPONSE_METADATA_MARKER] === true
          ? 'metadata'
          : item.type,
    );
    expect(kinds).toEqual(['text', 'image', 'text', 'metadata', 'clock']);
  });

  it('prints a non-js result once, with only the envelope identity beside it', () => {
    const envelope: ToolResult<{ handle: string; generation: number }> = {
      ok: true,
      response,
      result: { handle: 'v1.abc', generation: 1 },
    };
    const result = formatToolResult(envelope);
    const { value } = metadataBlock(result);
    // The success block prints the whole result; the metadata block adds the
    // envelope identity only, so nothing is printed twice.
    expect(value['ok']).toBe(true);
    expect(value).not.toHaveProperty('result');
    expect(JSON.parse(textBlocks(result)[0]!)).toEqual(envelope.result);
    // The shared reader rebuilds the exact envelope from the reply alone.
    expect(envelopeFromReply(result)).toEqual(envelope);
  });
});

describe('envelopeFromReply rebuilding the payload', () => {
  it('excludes a wrapper notice and rebuilds exactly the cell output', () => {
    const result = formatToolResult(jsEnvelope);
    const noticed = {
      ...result,
      content: [
        {
          type: 'text' as const,
          text: 'Session s-1 was reopened for this call.',
          _meta: { 'node-repl/notice': true },
        },
        ...result.content,
      ],
    };
    expect(envelopeFromReply(noticed)).toEqual(jsEnvelope);
  });

  it('returns null when the text no longer matches the recorded byte count', () => {
    const result = formatToolResult(jsEnvelope);
    const tampered = {
      ...result,
      content: result.content.map((block) =>
        block.type === 'text' && block.text === 'hello from the cell'
          ? { ...block, text: 'hello from the cells' }
          : block,
      ),
    };
    expect(envelopeFromReply(tampered)).toBeNull();
  });

  it('returns null when an image no longer matches its digest', () => {
    const result = formatToolResult(jsEnvelope);
    const tampered = {
      ...result,
      content: result.content.map((block) =>
        block.type === 'image'
          ? { ...block, data: PNG.replace('AAAA', 'AAAB') }
          : block,
      ),
    };
    expect(envelopeFromReply(tampered)).toBeNull();
  });
});
