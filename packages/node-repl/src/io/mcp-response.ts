import { createHash } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { JsResult, ResponseMetadata, ToolResult } from './types.js';
import { sessionHandle } from '../sessions/handles.js';

export const RESPONSE_CLOCK_MARKER = 'node-repl/response-clock';
/** Marks the text block that carries the envelope minus its payload. */
export const RESPONSE_METADATA_MARKER = 'node-repl/response-metadata';
/** Marks a notice a wrapper prepended to a finished reply, never cell output. */
export const RESPONSE_NOTICE_MARKER = 'node-repl/notice';

function marked(block: unknown, marker: string): boolean {
  return (
    isRecord(block) &&
    isRecord(block['_meta']) &&
    block['_meta'][marker] === true
  );
}

export function responseClockBlock(
  response: ResponseMetadata,
): CallToolResult['content'][number] {
  return {
    type: 'text',
    text: response.visibleText,
    _meta: { [RESPONSE_CLOCK_MARKER]: true },
  };
}

function isJsResult(value: unknown): value is JsResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'executionId' in value &&
    'terminal' in value &&
    'text' in value &&
    typeof value.text === 'string' &&
    'images' in value &&
    Array.isArray(value.images)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The envelope as text, without the payload.
 *
 * Text and image bytes already travel as content blocks, so this projection
 * elides exactly those two: the text length and each image's byte count and
 * digest stay behind. Everything else -- ids, counts, artifacts, operations,
 * error fields, session state -- is carried verbatim, so a client that reads
 * only text still receives the whole envelope. The transport re-stamps the
 * response metadata in this block at emission, like the clock block.
 */
export function envelopeMetadataBlock(
  envelope: ToolResult<unknown>,
): CallToolResult['content'][number] {
  const projected = JSON.parse(JSON.stringify(envelope)) as Record<
    string,
    unknown
  >;
  const result = projected['result'];
  if (!envelope.ok) {
    // The human text block already prints "code: message" and the clock block
    // prints the visible time, so the metadata block keeps only their sizes.
    // A refusal that repeated them can outgrow the success reply it replaces.
    const err = projected['error'];
    if (isRecord(err) && typeof err['message'] === 'string') {
      err['messageBytes'] = Buffer.byteLength(err['message']);
      delete err['message'];
    }
    const resp = projected['response'];
    if (isRecord(resp) && typeof resp['visibleText'] === 'string') {
      resp['visibleTextBytes'] = Buffer.byteLength(resp['visibleText']);
      delete resp['visibleText'];
    }
  } else if (!isJsResult(envelope.result)) {
    // This shape prints its whole result in its own block, so the metadata
    // block carries only the envelope around it -- plus the one field the
    // printed block drops, the sample clock, which the transport re-stamps.
    const printed = projected['result'];
    if (
      isRecord(printed) &&
      'retryTimestamp' in printed &&
      'capabilities' in printed &&
      'serverTime' in printed
    ) {
      projected['result'] = { serverTime: printed['serverTime'] };
    } else {
      delete projected['result'];
    }
  } else if (isRecord(result)) {
    const text = result['text'];
    if (typeof text === 'string') {
      result['textBytes'] = Buffer.byteLength(text);
      delete result['text'];
    }
    const images = result['images'];
    if (Array.isArray(images)) {
      result['images'] = images.map((image: unknown) => {
        if (!isRecord(image) || typeof image['data'] !== 'string') return image;
        const bytes = Buffer.from(image['data'], 'base64');
        return {
          mimeType: image['mimeType'],
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      });
    }
  }
  return {
    type: 'text',
    text: JSON.stringify({
      ...projected,
      // Tells the reader which block holds the payload: the blocks in front
      // (a JavaScript result) or the printed JSON one (every other success).
      ...(envelope.ok
        ? { payload: isJsResult(envelope.result) ? 'blocks' : 'printed' }
        : {}),
    }),
    _meta: { [RESPONSE_METADATA_MARKER]: true },
  };
}

/** Keep the machine envelope out of human text, especially image/base64 data. */
export function formatToolResult(
  envelope: ToolResult<unknown>,
): CallToolResult {
  const content: CallToolResult['content'] = [];
  let isError = !envelope.ok;
  if (!envelope.ok) {
    content.push({
      type: 'text',
      text: `${envelope.error.code}: ${envelope.error.message}`,
    });
    if (envelope.error.nextStep)
      content.push({ type: 'text', text: envelope.error.nextStep });
  } else if (isJsResult(envelope.result)) {
    const result = envelope.result;
    const owner = envelope.response.session?.owner;
    const handle =
      owner === undefined
        ? result.sessionId
        : sessionHandle(result.sessionId, result.generation, owner);
    if (result.text.length > 0)
      content.push({ type: 'text', text: result.text });
    for (const image of result.images) {
      content.push({
        type: 'image',
        data: image.data,
        mimeType: image.mimeType,
      });
    }
    content.push({
      type: 'text',
      text: `JavaScript ${result.terminal}. Execution: ${result.executionId}; request: ${result.requestId}; session: ${handle}; generation: ${result.generation}.${result.truncated ? ' Output was truncated at the size limit.' : ''}`,
    });
    isError = result.terminal !== 'succeeded';
  } else {
    let result = envelope.result;
    // The response clock is rendered separately at emission. Do not serialize
    // an earlier capabilities clock into human text alongside that fresh one.
    if (
      typeof result === 'object' &&
      result !== null &&
      'retryTimestamp' in result &&
      'capabilities' in result &&
      'serverTime' in result
    ) {
      const { serverTime: _clock, ...details } = result;
      result = details;
    }
    content.push({
      type: 'text',
      text: JSON.stringify(result) ?? 'Completed.',
    });
  }
  // Every reply carries the envelope's identity as text: a JavaScript reply
  // and a failure need the whole thing, and a plain success repeats only what
  // its own block does not already print (ok and the response metadata).
  content.push(envelopeMetadataBlock(envelope));
  content.push(responseClockBlock(envelope.response));
  return {
    content,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * The envelope a reply carries, as a reader with only the message sees it.
 *
 * The metadata block holds everything but the payload; the payload itself is
 * the blocks in front of it. A JavaScript reply's text is every text block but
 * the footer, and its images are its image blocks; a plain success printed its
 * result as JSON in the block in front of the metadata block.
 */
export function envelopeFromReply(reply: unknown): ToolResult<unknown> | null {
  if (!isRecord(reply)) return null;
  // A reply that still carries a structured envelope (the transport's own
  // SDK-failure fallback) exposes it directly.
  const carried = reply['structuredContent'];
  if (
    isRecord(carried) &&
    typeof carried['ok'] === 'boolean' &&
    isRecord(carried['response'])
  )
    return carried as ToolResult<unknown>;
  if (!Array.isArray(reply['content'])) return null;
  const content = reply['content'];
  const index = content.findIndex(
    (block) =>
      isRecord(block) &&
      isRecord(block['_meta']) &&
      block['_meta'][RESPONSE_METADATA_MARKER] === true,
  );
  if (index < 0) return null;
  const block = content[index];
  if (!isRecord(block) || typeof block['text'] !== 'string') return null;
  let base: unknown;
  try {
    base = JSON.parse(block['text']);
  } catch {
    return null;
  }
  if (!isRecord(base) || typeof base['ok'] !== 'boolean') return null;
  const marker = base['payload'];
  delete base['payload'];
  const envelope = base as ToolResult<unknown>;
  if (!envelope.ok) {
    const error = isRecord(envelope.error) ? { ...envelope.error } : null;
    if (error === null || typeof error['messageBytes'] !== 'number')
      return null;
    // The error text is the first text block that is not a notice, the clock
    // or this metadata block; a wrapper may put a notice in front of it.
    const head = content.find(
      (item) =>
        isRecord(item) &&
        item['type'] === 'text' &&
        !marked(item, RESPONSE_NOTICE_MARKER) &&
        !marked(item, RESPONSE_CLOCK_MARKER) &&
        !marked(item, RESPONSE_METADATA_MARKER),
    );
    if (!isRecord(head) || typeof head['text'] !== 'string') return null;
    const prefix =
      typeof error['code'] === 'string' ? `${String(error['code'])}: ` : '';
    if (!head['text'].startsWith(prefix)) return null;
    const message = head['text'].slice(prefix.length);
    if (Buffer.byteLength(message) !== error['messageBytes']) return null;
    delete error['messageBytes'];
    error['message'] = message;
    const response = isRecord(envelope.response)
      ? { ...envelope.response }
      : null;
    if (response !== null && typeof response['visibleTextBytes'] === 'number') {
      const clock = content.find((item) => marked(item, RESPONSE_CLOCK_MARKER));
      if (!isRecord(clock) || typeof clock['text'] !== 'string') return null;
      if (Buffer.byteLength(clock['text']) !== response['visibleTextBytes'])
        return null;
      delete response['visibleTextBytes'];
      response['visibleText'] = clock['text'];
    }
    return {
      ...envelope,
      error,
      ...(response === null ? {} : { response }),
    } as ToolResult<unknown>;
  }
  const payload = content.slice(0, index);
  const texts = payload.filter(
    (item): item is { type: 'text'; text: string } =>
      isRecord(item) &&
      item['type'] === 'text' &&
      typeof item['text'] === 'string',
  );
  if (marker !== 'blocks') {
    // A plain success printed its result verbatim in the block before this one.
    const printed = texts.at(-1);
    if (printed === undefined) return null;
    try {
      const printedResult: unknown = JSON.parse(printed.text);
      // The metadata block adds back only what the printed block drops.
      const merged =
        isRecord(printedResult) && isRecord(envelope.result)
          ? { ...printedResult, ...envelope.result }
          : printedResult;
      return { ...envelope, result: merged };
    } catch {
      return null;
    }
  }
  // A JavaScript result: everything before the footer is the cell's output.
  // A wrapper's prepended notice is not output, so it is excluded by marker.
  const outputTexts = texts.filter(
    (item) => !marked(item, RESPONSE_NOTICE_MARKER),
  );
  const output = outputTexts
    .slice(0, Math.max(0, outputTexts.length - 1))
    .map((item) => item.text)
    .join('');
  const images = payload.flatMap((item) =>
    isRecord(item) && item['type'] === 'image'
      ? [{ mimeType: item['mimeType'], data: item['data'] }]
      : [],
  );
  // The metadata block kept the digest of what it elided. Rebuild the payload
  // only if it reproduces those bytes exactly; a mismatch means the reply was
  // altered, and a wrong reconstruction is worse than none.
  const kept = envelope.result as Record<string, unknown>;
  const textBytes = kept['textBytes'];
  if (typeof textBytes !== 'number') return null;
  if (Buffer.byteLength(output) !== textBytes) return null;
  const expected = kept['images'];
  if (!Array.isArray(expected) || expected.length !== images.length)
    return null;
  for (const [i, image] of images.entries()) {
    const want = expected[i];
    if (!isRecord(want)) return null;
    if (typeof want['bytes'] !== 'number' || typeof want['sha256'] !== 'string')
      return null;
    if (want['mimeType'] !== image.mimeType) return null;
    if (typeof image.data !== 'string') return null;
    const bytes = Buffer.from(image.data, 'base64');
    if (bytes.length !== want['bytes']) return null;
    if (createHash('sha256').update(bytes).digest('hex') !== want['sha256'])
      return null;
  }
  const result: Record<string, unknown> = { ...kept };
  delete result['textBytes'];
  result['text'] = output;
  result['images'] = images;
  return { ...envelope, result };
}
