/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import { classifyRegistryView } from '../../scripts/verify-registry.mjs';

describe('registry probe classification', () => {
  it('reads an integrity from a successful view', () => {
    expect(
      classifyRegistryView({
        status: 0,
        stdout: 'sha512-abc==\n',
        stderr: '',
      }),
    ).toEqual({ kind: 'integrity', integrity: 'sha512-abc==' });
  });

  it('reads a successful view with no integrity as absent', () => {
    expect(
      classifyRegistryView({ status: 0, stdout: '\n', stderr: '' }),
    ).toEqual({ kind: 'absent' });
  });

  it('reads a 404 as absent, which the dry-run publish then covers', () => {
    expect(
      classifyRegistryView({
        status: 1,
        stdout: '',
        stderr:
          'npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/x',
      }),
    ).toEqual({ kind: 'absent' });
  });

  it('treats a network failure as an outage, never as absence', () => {
    const result = classifyRegistryView({
      status: 1,
      stdout: '',
      stderr: 'npm ERR! code ENOTFOUND\nnpm ERR! network request failed',
    });
    expect(result.kind).toBe('outage');
    if (result.kind === 'outage') expect(result.detail).toContain('ENOTFOUND');
  });

  it('treats a timeout as an outage', () => {
    expect(
      classifyRegistryView({
        status: null,
        stdout: '',
        stderr: 'npm ERR! code ETIMEDOUT',
      }).kind,
    ).toBe('outage');
  });

  it('treats an unreadable failure as an outage, not as absence', () => {
    expect(
      classifyRegistryView({ status: 7, stdout: '', stderr: 'something odd' })
        .kind,
    ).toBe('outage');
  });
});
