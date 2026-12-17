/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

function sources(directory: string, out: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
    const full = path.join(directory, name);
    if (statSync(full).isDirectory()) {
      sources(full, out);
    } else if (name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Every SessionRegistry must be given a measured capability set. The option is
 * required by the interface, so this pins the intent as well: a construction
 * that omits it fails to compile, and this test says why it must not be
 * relaxed back to a default.
 */
describe('session registry capability wiring', () => {
  it('passes a capability set at every construction site', () => {
    const files = [
      ...sources(path.join(root, 'src')),
      ...sources(path.join(root, 'tests')),
    ];
    const sites = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      let index = text.indexOf('new SessionRegistry({');
      while (index > -1) {
        // A window keeps nested object literals (runtime, reservations) in
        // view; the option may be written longhand or as a shorthand key.
        const literal = text.slice(index, index + 2000);
        sites.push({ file: path.relative(root, file), literal });
        index = text.indexOf('new SessionRegistry({', index + 1);
      }
    }
    expect(sites.length).toBeGreaterThan(0);
    const missing = sites
      .filter(
        (site) =>
          !(
            site.literal.includes('capabilities:') ||
            site.literal.includes('capabilities,')
          ),
      )
      .map((site) => site.file);
    expect(missing).toEqual([]);
  });

  it('has no fallback capability set left in the registry', () => {
    const source = readFileSync(
      path.join(root, 'src', 'sessions', 'registry.ts'),
      'utf8',
    );
    expect(source).not.toMatch(
      /options\.capabilities\s*\?\?\s*createSessionCapabilities\(\)/,
    );
    expect(source).toMatch(/readonly capabilities: CapabilitySet;/);
  });
});
