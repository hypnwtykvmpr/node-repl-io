/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createConsentCooldownStore } from './runtime.js';

const homes: string[] = [];

function home(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cooldown-'));
  homes.push(directory);
  return path.join(directory, 'relay-home');
}

afterEach(() => {
  for (const directory of homes.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const cooldown = {
  denials: 2,
  lastDeniedAt: '2026-09-14T00:00:00.000Z',
  until: '2026-09-14T00:01:00.000Z',
};

describe('createConsentCooldownStore', () => {
  it('keeps the cooldown across relay processes in a private file', () => {
    const relayHome = home();
    createConsentCooldownStore(relayHome).write(cooldown);
    expect(createConsentCooldownStore(relayHome).read()).toEqual(cooldown);
    const file = path.join(relayHome, 'consent-cooldown.json');
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(
      fs.readdirSync(relayHome).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('clears the cooldown and tolerates clearing an absent one', () => {
    const relayHome = home();
    const store = createConsentCooldownStore(relayHome);
    store.write(undefined);
    store.write(cooldown);
    store.write(undefined);
    expect(store.read()).toBeUndefined();
    expect(fs.existsSync(path.join(relayHome, 'consent-cooldown.json'))).toBe(
      false,
    );
  });

  it('reads a missing or malformed file as no cooldown', () => {
    const relayHome = home();
    const store = createConsentCooldownStore(relayHome);
    expect(store.read()).toBeUndefined();
    fs.mkdirSync(relayHome, { recursive: true });
    const file = path.join(relayHome, 'consent-cooldown.json');
    for (const text of [
      'not json',
      'null',
      '{"denials":"2","lastDeniedAt":"2026-09-14T00:00:00.000Z","until":"2026-09-14T00:01:00.000Z"}',
      '{"denials":0,"lastDeniedAt":"2026-09-14T00:00:00.000Z","until":"2026-09-14T00:01:00.000Z"}',
      '{"denials":1,"lastDeniedAt":"yesterday","until":"2026-09-14T00:01:00.000Z"}',
      '{"denials":1,"lastDeniedAt":"2026-09-14T00:00:00.000Z"}',
    ]) {
      fs.writeFileSync(file, text);
      expect(store.read()).toBeUndefined();
    }
  });
});
