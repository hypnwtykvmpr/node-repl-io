/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * How to read an `npm view <name>@<version> dist.integrity` result.
 *
 * A registry outage must never be read as "the version is absent": that would
 * turn an unreachable registry into a dry-run publish against it, and the
 * release would look verified while nothing was compared. Only a successful
 * read, or a definite 404, answers the question this probe asks.
 */

const ABSENT_CODES = ['E404', 'E404_NOT_FOUND'];

function absentFailure(text) {
  return (
    ABSENT_CODES.some((code) => text.includes(code)) ||
    /\b404\b[^\n]*\bnot found\b/i.test(text) ||
    /\bE404\b/.test(text)
  );
}

/**
 * @param {{status: number|null, stdout: string, stderr: string}} result
 * @returns {{kind: 'integrity', integrity: string} | {kind: 'absent'} |
 *   {kind: 'outage', detail: string}}
 */
export function classifyRegistryView(result) {
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  if (result.status === 0) {
    const integrity = stdout.trim();
    return integrity.length === 0
      ? { kind: 'absent' }
      : { kind: 'integrity', integrity };
  }
  const text = `${stdout}\n${stderr}`;
  if (absentFailure(text)) return { kind: 'absent' };
  const firstLine = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return {
    kind: 'outage',
    detail: `npm view exited with status ${String(result.status)}: ${firstLine ?? 'no output'}`,
  };
}
