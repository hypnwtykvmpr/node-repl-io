/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// Host-selection witness for the D1 native target policy: default selection,
// explicit override, mismatch, development-root-only referral, and unknown
// hosts each take their documented path.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { resolveNativeExpectation } from './verify-host-policy.mjs';

test('default selects the host target on a qualified host', () => {
  assert.equal(resolveNativeExpectation([], 'win32', 'x64'), 'win32-x64');
  assert.equal(resolveNativeExpectation([], 'darwin', 'arm64'), 'darwin-arm64');
});

test('an explicit override matching the host is accepted', () => {
  assert.equal(
    resolveNativeExpectation(
      ['--native-expectation', 'win32-x64'],
      'win32',
      'x64',
    ),
    'win32-x64',
  );
});

test('an override for another host is refused', () => {
  assert.throws(
    () =>
      resolveNativeExpectation(
        ['--native-expectation', 'darwin-arm64'],
        'win32',
        'x64',
      ),
    /cannot run on win32-x64/,
  );
});

test('development-root-only targets get the development-lane referral', () => {
  assert.throws(
    () => resolveNativeExpectation([], 'darwin', 'x64'),
    /development lane/,
  );
  assert.throws(
    () =>
      resolveNativeExpectation(
        ['--native-expectation', 'linux-arm64'],
        'linux',
        'arm64',
      ),
    /development lane/,
  );
});

test('unqualified installed targets still verify', () => {
  assert.equal(resolveNativeExpectation([], 'win32', 'arm64'), 'win32-arm64');
  assert.equal(resolveNativeExpectation([], 'linux', 'x64'), 'linux-x64');
});

test('a host with no native target fails rather than passing falsely', () => {
  assert.throws(
    () => resolveNativeExpectation([], 'freebsd', 'x64'),
    /has no native target/,
  );
  assert.throws(
    () =>
      resolveNativeExpectation(
        ['--native-expectation', 'sparc'],
        'win32',
        'x64',
      ),
    /platform-architecture pair/,
  );
});

test('a missing flag value is an error', () => {
  assert.throws(
    () => resolveNativeExpectation(['--native-expectation'], 'win32', 'x64'),
    /missing --native-expectation/,
  );
});
