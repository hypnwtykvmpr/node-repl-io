/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  consentMessage,
  handleHttpRequest,
  parseConnectBody,
  serveConnection,
  type AgentContext,
  type ConsentCooldown,
  type RelayRecord,
} from './agent.js';
import {
  CONSENT_COOLDOWN_BASE_MS,
  CONSENT_COOLDOWN_MAX_MS,
  CONSENT_DENIAL_MEMORY_MS,
} from './constants.js';
import type { HttpRequest } from './http.js';

const ORIGIN = 'https://devbox.example:4170';
const HOST = '127.0.0.1:47821';

function context(overrides: Partial<AgentContext> = {}) {
  let record: RelayRecord | undefined;
  let cooldown: ConsentCooldown | undefined;
  const ctx: AgentContext = {
    port: 47821,
    version: '0.1.5',
    pid: 100,
    processIdentity: 'self',
    acquireConsentLock: async () => () => undefined,
    askConsent: vi.fn(async () => true),
    readRecord: () => record,
    writeRecord: (next) => {
      record = next;
    },
    readConsentCooldown: () => cooldown,
    writeConsentCooldown: (next) => {
      cooldown = next;
    },
    ownsProcess: () => true,
    terminate: vi.fn(),
    startRelay: vi.fn(async () => undefined),
    now: () => new Date('2026-09-14T00:00:00Z'),
    ...overrides,
  };
  return {
    ctx,
    record: () => record,
    setRecord: (next: RelayRecord) => {
      record = next;
    },
    cooldown: () => cooldown,
  };
}

function req(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body = '',
): HttpRequest {
  return { method, path, headers: { host: HOST, ...headers }, body };
}

const connectBody = JSON.stringify({
  daemonUrl: `${ORIGIN}/`,
  sessionId: 'session-1',
  token: 'secret',
});

describe('handleHttpRequest', () => {
  it('rejects concurrent approvals before prompting and releases admission after denial', async () => {
    let held = false;
    let answer!: (allowed: boolean) => void;
    const { ctx } = context({
      acquireConsentLock: async () => {
        if (held) return undefined;
        held = true;
        return () => {
          held = false;
        };
      },
      askConsent: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
          }),
      ),
    });
    const request = req('POST', '/connect', { origin: ORIGIN }, connectBody);
    const first = handleHttpRequest(request, ctx);
    await vi.waitFor(() => expect(ctx.askConsent).toHaveBeenCalledOnce());
    const second = await handleHttpRequest(
      { ...request, headers: { host: HOST, origin: 'https://other.example' } },
      ctx,
    );
    expect(second.status).toBe(409);
    expect(JSON.parse(second.body).code).toBe('consent_busy');
    expect(ctx.askConsent).toHaveBeenCalledOnce();
    answer(false);
    expect((await first).status).toBe(403);
    expect(held).toBe(false);
    ctx.now = () =>
      new Date(Date.parse('2026-09-14T00:00:00Z') + CONSENT_COOLDOWN_BASE_MS);
    ctx.askConsent = vi.fn(async () => {
      throw new Error('dialog failed');
    });
    await expect(handleHttpRequest(request, ctx)).rejects.toThrow(
      'dialog failed',
    );
    expect(held).toBe(false);
    expect(ctx.startRelay).not.toHaveBeenCalled();
  });

  it('refuses a foreign Host so a rebound DNS name cannot reach the relay', async () => {
    const { ctx } = context();
    const outcome = await handleHttpRequest(
      req('GET', '/status', {
        host: 'evil.example:47821',
        origin: 'http://evil.example:47821',
      }),
      ctx,
    );
    expect(outcome.status).toBe(421);
    expect(outcome.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('answers the preflight with CORS and the private-network opt-in', async () => {
    const { ctx } = context();
    const outcome = await handleHttpRequest(
      req('OPTIONS', '/connect', { origin: ORIGIN }),
      ctx,
    );
    expect(outcome.status).toBe(204);
    expect(outcome.headers).toMatchObject({
      'access-control-allow-origin': ORIGIN,
      'access-control-allow-private-network': 'true',
    });
  });

  it('asks the person at the computer, records the relay, and starts it after the reply', async () => {
    const { ctx, record } = context();
    const outcome = await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );
    expect(ctx.askConsent).toHaveBeenCalledWith(
      expect.stringContaining('can run code on this computer'),
    );
    expect(outcome.status).toBe(202);
    expect(ctx.startRelay).not.toHaveBeenCalled();
    expect(record()).toMatchObject({
      pid: 100,
      processIdentity: 'self',
      origin: ORIGIN,
      phase: 'connecting',
    });
    expect(JSON.stringify(record())).not.toContain('secret');

    await outcome.after?.();
    expect(ctx.startRelay).toHaveBeenCalledWith(
      { daemonUrl: `${ORIGIN}/`, sessionId: 'session-1', token: 'secret' },
      ORIGIN,
    );
  });

  it('records a relay startup failure after returning the accepted response', async () => {
    const { ctx, record } = context({
      startRelay: vi.fn(async () => {
        throw new Error('cannot start relay');
      }),
    });
    const outcome = await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );

    expect(outcome.status).toBe(202);
    await expect(outcome.after?.()).resolves.toBeUndefined();
    expect(record()).toMatchObject({
      pid: null,
      phase: 'failed',
      message: 'cannot start relay',
    });
  });

  it('reports a declined request and starts nothing', async () => {
    const { ctx, record } = context({ askConsent: vi.fn(async () => false) });
    const outcome = await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );
    expect(outcome.status).toBe(403);
    expect(JSON.parse(outcome.body)).toEqual({ ok: false, code: 'denied' });
    expect(outcome.after).toBeUndefined();
    expect(record()).toBeUndefined();
  });

  it('never asks for a request without an Origin', async () => {
    const { ctx } = context();
    const outcome = await handleHttpRequest(
      req('POST', '/connect', {}, connectBody),
      ctx,
    );
    expect(outcome.status).toBe(403);
    expect(ctx.askConsent).not.toHaveBeenCalled();
  });

  it('replaces a running relay once the new one is approved', async () => {
    const { ctx, setRecord } = context();
    setRecord({
      pid: 42,
      processIdentity: 'old-relay',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'old',
      phase: 'connected',
      updatedAt: '',
    });
    await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );
    expect(ctx.terminate).toHaveBeenCalledWith(42);
  });

  it('shows the connection only to the page that started it', async () => {
    const { ctx, setRecord } = context();
    setRecord({
      pid: 42,
      processIdentity: 'old-relay',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'session-1',
      phase: 'connected',
      updatedAt: '',
    });
    const own = await handleHttpRequest(
      req('GET', '/status', { origin: ORIGIN }),
      ctx,
    );
    expect(JSON.parse(own.body)).toMatchObject({
      ok: true,
      version: '0.1.5',
      active: { sessionId: 'session-1', phase: 'connected' },
    });
    const other = await handleHttpRequest(
      req('GET', '/status', { origin: 'https://other.example' }),
      ctx,
    );
    expect(JSON.parse(other.body)).toEqual({ ok: true, version: '0.1.5' });
  });

  it('reads a relay that died without saying so as stopped', async () => {
    const { ctx, setRecord } = context({ ownsProcess: () => false });
    setRecord({
      pid: 42,
      processIdentity: 'old-relay',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'session-1',
      phase: 'connected',
      updatedAt: '',
    });
    const outcome = await handleHttpRequest(
      req('GET', '/status', { origin: ORIGIN }),
      ctx,
    );
    expect(JSON.parse(outcome.body).active.phase).toBe('stopped');
  });

  it('disconnects only for the page that connected', async () => {
    const { ctx, setRecord, record } = context();
    setRecord({
      pid: 42,
      processIdentity: 'old-relay',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'session-1',
      phase: 'connected',
      updatedAt: '',
    });
    const other = await handleHttpRequest(
      req('POST', '/disconnect', { origin: 'https://other.example' }),
      ctx,
    );
    expect(other.status).toBe(409);
    expect(ctx.terminate).not.toHaveBeenCalled();

    const own = await handleHttpRequest(
      req('POST', '/disconnect', { origin: ORIGIN }),
      ctx,
    );
    expect(own.status).toBe(200);
    expect(ctx.terminate).toHaveBeenCalledWith(42);
    expect(record()).toMatchObject({ pid: null, phase: 'stopped' });
  });

  it('does not signal a reused pid without the recorded relay identity', async () => {
    const { ctx, setRecord } = context({ ownsProcess: () => true });
    setRecord({
      pid: 42,
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'old',
      phase: 'connected',
      updatedAt: '',
    });

    await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );
    expect(ctx.terminate).not.toHaveBeenCalled();
  });
});

describe('consent cooldown after a Deny', () => {
  const start = Date.parse('2026-09-14T00:00:00Z');
  const connect = (ctx: AgentContext, origin = ORIGIN) =>
    handleHttpRequest(req('POST', '/connect', { origin }, connectBody), ctx);
  const at = (ctx: AgentContext, ms: number) => {
    ctx.now = () => new Date(start + ms);
  };

  it('refuses a prompt inside the cooldown without a dialog and asks again after it', async () => {
    const { ctx, cooldown } = context({ askConsent: vi.fn(async () => false) });
    expect((await connect(ctx)).status).toBe(403);
    expect(cooldown()).toEqual({
      denials: 1,
      lastDeniedAt: new Date(start).toISOString(),
      until: new Date(start + CONSENT_COOLDOWN_BASE_MS).toISOString(),
    });

    at(ctx, CONSENT_COOLDOWN_BASE_MS - 1);
    const inside = await connect(ctx, 'https://other.example');
    expect(inside.status).toBe(429);
    expect(inside.headers['retry-after']).toBe('1');
    expect(JSON.parse(inside.body)).toMatchObject({
      ok: false,
      code: 'consent_cooldown',
      retryAfterSeconds: 1,
    });
    expect(ctx.askConsent).toHaveBeenCalledOnce();
    expect(ctx.startRelay).not.toHaveBeenCalled();

    at(ctx, CONSENT_COOLDOWN_BASE_MS);
    ctx.askConsent = vi.fn(async () => true);
    const after = await connect(ctx);
    expect(after.status).toBe(202);
    expect(ctx.askConsent).toHaveBeenCalledOnce();
    expect(cooldown()).toBeUndefined();
  });

  it('doubles the cooldown for each consecutive Deny up to the cap', async () => {
    const { ctx, cooldown } = context({ askConsent: vi.fn(async () => false) });
    let elapsed = 0;
    let expected = CONSENT_COOLDOWN_BASE_MS;
    for (let denial = 1; denial <= 8; denial += 1) {
      at(ctx, elapsed);
      expect((await connect(ctx)).status).toBe(403);
      expect(cooldown()?.denials).toBe(denial);
      expect(Date.parse(cooldown()!.until) - (start + elapsed)).toBe(expected);
      elapsed += expected;
      expected = Math.min(expected * 2, CONSENT_COOLDOWN_MAX_MS);
    }
    expect(
      Date.parse(cooldown()!.until) - Date.parse(cooldown()!.lastDeniedAt),
    ).toBe(CONSENT_COOLDOWN_MAX_MS);
  });

  it('forgets denials older than the memory window', async () => {
    const { ctx, cooldown } = context({ askConsent: vi.fn(async () => false) });
    expect((await connect(ctx)).status).toBe(403);
    at(ctx, CONSENT_DENIAL_MEMORY_MS);
    expect((await connect(ctx)).status).toBe(403);
    expect(cooldown()?.denials).toBe(1);
    expect(Date.parse(cooldown()!.until)).toBe(
      start + CONSENT_DENIAL_MEMORY_MS + CONSENT_COOLDOWN_BASE_MS,
    );
  });

  it('ignores a cooldown left ahead of a clock that went back', async () => {
    const { ctx, cooldown } = context({
      readConsentCooldown: () => ({
        denials: 1,
        lastDeniedAt: new Date(start + 24 * 60 * 60_000).toISOString(),
        until: new Date(
          start + 24 * 60 * 60_000 + CONSENT_COOLDOWN_BASE_MS,
        ).toISOString(),
      }),
    });
    expect((await connect(ctx)).status).toBe(202);
    expect(ctx.askConsent).toHaveBeenCalledOnce();
    expect(cooldown()).toBeUndefined();
  });

  it('does not start a cooldown for a request cancelled before the dialog', async () => {
    const { ctx, cooldown } = context();
    const controller = new AbortController();
    controller.abort();
    const outcome = await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
      controller.signal,
    );
    expect(outcome.status).toBe(409);
    expect(ctx.askConsent).not.toHaveBeenCalled();
    expect(cooldown()).toBeUndefined();
  });

  it('still answers denied when the cooldown cannot be recorded', async () => {
    const { ctx } = context({
      askConsent: vi.fn(async () => false),
      writeConsentCooldown: () => {
        throw new Error('disk full');
      },
    });
    const outcome = await connect(ctx);
    expect(outcome.status).toBe(403);
    expect(JSON.parse(outcome.body).code).toBe('denied');
  });
});

describe('parseConnectBody / consentMessage', () => {
  it('validates the daemon URL, session and workspace', () => {
    expect(parseConnectBody('{')).toBe('body is not JSON');
    expect(
      parseConnectBody(
        JSON.stringify({ daemonUrl: 'file:///etc', sessionId: 's' }),
      ),
    ).toBe('daemonUrl must be http or https');
    expect(
      parseConnectBody(
        JSON.stringify({ daemonUrl: 'https://u:p@h/', sessionId: 's' }),
      ),
    ).toBe('daemonUrl must not carry credentials');
    expect(
      parseConnectBody(
        JSON.stringify({
          daemonUrl: 'https://h/',
          sessionId: 's',
          workspace: { kind: 'cwd', value: '/w' },
        }),
      ),
    ).toEqual({
      daemonUrl: 'https://h/',
      sessionId: 's',
      workspace: { kind: 'cwd', value: '/w' },
    });
  });

  it('names both sites when the page and the session differ', () => {
    const message = consentMessage('https://page.example', {
      daemonUrl: 'https://devbox.example:4170/',
      sessionId: 's',
    });
    expect(message).toContain('session on devbox.example:4170');
    expect(message).toContain('are on different sites');
  });
});

class MemorySocket extends Duplex {
  readonly written: string[] = [];
  override _read(): void {
    // Data is pushed by the test.
  }
  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: () => void,
  ): void {
    this.written.push(chunk.toString('utf8'));
    done();
  }
}

describe('serveConnection', () => {
  it('leaves the working relay untouched when approval arrives after disconnecting the request', async () => {
    let approve!: (allowed: boolean) => void;
    const { ctx, record, setRecord } = context({
      askConsent: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            approve = resolve;
          }),
      ),
    });
    const previous: RelayRecord = {
      pid: 200,
      processIdentity: 'previous',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'old-session',
      phase: 'connected',
      updatedAt: '',
    };
    setRecord(previous);
    const socket = new MemorySocket();
    const done = serveConnection(socket, { http: ctx });
    socket.push(
      `POST /connect HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${ORIGIN}\r\nContent-Length: ${Buffer.byteLength(connectBody)}\r\n\r\n${connectBody}`,
    );
    await vi.waitFor(() => expect(ctx.askConsent).toHaveBeenCalledOnce());
    socket.destroy();
    await new Promise<void>((resolve) => socket.once('close', resolve));
    approve(true);
    await done;
    expect(ctx.terminate).not.toHaveBeenCalled();
    expect(ctx.startRelay).not.toHaveBeenCalled();
    expect(record()).toBe(previous);
  });

  it('answers an HTTP request and closes', async () => {
    const { ctx } = context();
    const socket = new MemorySocket();
    const done = serveConnection(socket, {
      http: ctx,
    });
    socket.push(
      `GET /status HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${ORIGIN}\r\n\r\n`,
    );
    await done;
    const response = socket.written.join('');
    expect(response.startsWith('HTTP/1.1 200 OK\r\n')).toBe(true);
    expect(response).toContain(`access-control-allow-origin: ${ORIGIN}`);
  });
});
