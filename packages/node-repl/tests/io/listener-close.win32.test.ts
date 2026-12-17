// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { cellJson, startCapBroker } from './fixtures/cap/harness.js';

it('closes an owned Windows pipe listener through MCP', async () => {
  const broker = await startCapBroker();
  try {
    const session = await broker.session();
    const name = 'listener-close-' + randomUUID();
    const { listener } = await cellJson<{ listener: string }>(
      broker,
      `const opened = await nodeRepl.io.pipe.listen({
        requestId: nodeRepl.io.newRequestId(),
        endpoint: { kind: 'local', name: ${JSON.stringify(name)} },
        deadlineMs: 30000,
        consumerMode: 'retained',
      });
      nodeRepl.write('RESULT ' + JSON.stringify({ listener: opened.listenerId }));`,
    );

    expect(
      await broker.ok('io_listener_close', {
        session,
        listener,
        closeConnections: false,
      }),
    ).toEqual({ closed: true, pending: [], pendingCleanup: [] });

    expect(
      await broker.call('io_pipe_accept', {
        session,
        listener,
        requestId: broker.requestId(),
        deadlineMs: 500,
        consumerMode: 'retained',
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'ENDPOINT_CLOSED' },
    });
  } finally {
    await broker.close();
  }
});
