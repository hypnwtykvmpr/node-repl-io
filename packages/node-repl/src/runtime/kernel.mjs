/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import vm from 'node:vm';
import fs from 'node:fs';
import process from 'node:process';
import { execFile } from 'node:child_process';
import v8 from 'node:v8';
import { Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';
import { webcrypto, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { URL, URLSearchParams, fileURLToPath } from 'node:url';
import {
  inspect,
  TextDecoder,
  TextEncoder,
  types as utilTypes,
} from 'node:util';
import {
  setTimeout as hostSetTimeout,
  setInterval as hostSetInterval,
  setImmediate as hostSetImmediate,
  clearTimeout as hostClearTimeout,
  clearInterval as hostClearInterval,
  clearImmediate as hostClearImmediate,
} from 'node:timers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createModuleLoader } from './module-loader.mjs';
import { createManagedIo, setCurrentManagedIo } from './managed-io.mjs';
import { createManagedIoFacade } from './managed-io-facade.mjs';
import { createDesktopHost, gateCua } from './desktop-host.mjs';

const desktopHost = createDesktopHost(send, undefined, desktopError);

/** One bounded request/reply pair for the read-only process snapshot. */
const processTreePending = new Map();
let processTreeSequence = 0;
function callProcessTree(spec) {
  const callId = String(processTreeSequence++);
  return new Promise((resolve, reject) => {
    processTreePending.set(callId, { resolve, reject });
    try {
      send({
        type: 'processTreeCall',
        callId,
        payload: JSON.stringify(spec === undefined ? {} : spec),
      });
    } catch (error) {
      processTreePending.delete(callId);
      reject(error);
    }
  });
}

const protocolOutput = fs.createWriteStream(null, { fd: 3 });
const protocolInput = fs.createReadStream(null, { fd: 4 });
const asyncContext = new AsyncLocalStorage();

const rawHostPromiseThen = Promise.prototype.then;
const rawHostPromiseResolve = Promise.resolve;
const rawHostPromiseAll = Promise.all;
const rawHostPromiseAllSettled = Promise.allSettled;
const rawHostPromiseRace = Promise.race;
const rawHostPromiseAny = Promise.any;
const rawEventTargetAddEventListener =
  globalThis.EventTarget.prototype.addEventListener;
const rawEventTargetRemoveEventListener =
  globalThis.EventTarget.prototype.removeEventListener;
const hostNeverSettlingPromise = new Promise(() => {});

let nextHookReactionId = 1;
const hookReactionsById = new Map();
const hookReactionByPromise = new WeakMap();
const admittedHookPromises = new WeakSet();
let nextHookCombinatorId = 1;
const activeHookCombinators = new Map();

function registerHookReaction(sourcePromise) {
  const store = asyncContext.getStore();
  if (store?.cellEndHook !== true) return 0;
  const sourceObject =
    sourcePromise !== null &&
    (typeof sourcePromise === 'object' || typeof sourcePromise === 'function')
      ? sourcePromise
      : null;
  const id = nextHookReactionId++;
  const meta = {
    scope: store,
    source: sourceObject,
    derived: null,
    deps: new Set(),
    sources: new Set(),
    barrierAdmitted:
      sourceObject !== null && admittedHookPromises.has(sourceObject),
  };
  if (sourceObject !== null) {
    const parent = hookReactionByPromise.get(sourceObject);
    if (parent !== undefined) meta.deps.add(parent);
  }
  for (const entry of activeHookCombinators.values()) {
    entry.deps.add(meta);
  }
  hookReactionsById.set(id, meta);
  store.onSettle?.add(() => {
    hookReactionsById.delete(id);
  });
  return id;
}

function bindHookReactionPromise(id, derivedPromise) {
  const meta = hookReactionsById.get(id);
  if (
    meta !== undefined &&
    derivedPromise !== null &&
    (typeof derivedPromise === 'object' || typeof derivedPromise === 'function')
  ) {
    meta.derived = derivedPromise;
    hookReactionByPromise.set(derivedPromise, meta);
    if (meta.barrierAdmitted) {
      admittedHookPromises.add(derivedPromise);
    }
  }
}

function canRunHookReaction(id) {
  const meta = hookReactionsById.get(id);
  if (meta === undefined) return false;
  return Boolean(
    meta.scope.hookActive || (meta.barrierAdmitted && !meta.scope.cellSettled),
  );
}

function beginHookCombinator() {
  const store = asyncContext.getStore();
  if (store?.cellEndHook !== true) return 0;
  const id = nextHookCombinatorId++;
  activeHookCombinators.set(id, {
    scope: store,
    deps: new Set(),
    sources: new Set(),
  });
  return id;
}

function recordActiveHookCombinatorSource(item, resolvedPromise) {
  if (activeHookCombinators.size === 0) return;
  const itemObj =
    item !== null && (typeof item === 'object' || typeof item === 'function')
      ? item
      : null;
  const resolvedObj =
    resolvedPromise !== null &&
    (typeof resolvedPromise === 'object' ||
      typeof resolvedPromise === 'function')
      ? resolvedPromise
      : null;
  for (const entry of activeHookCombinators.values()) {
    if (itemObj !== null) {
      entry.sources.add(itemObj);
      const itemMeta = hookReactionByPromise.get(itemObj);
      if (itemMeta !== undefined) entry.deps.add(itemMeta);
    }
    if (resolvedObj !== null) {
      entry.sources.add(resolvedObj);
      const resolvedMeta = hookReactionByPromise.get(resolvedObj);
      if (resolvedMeta !== undefined) entry.deps.add(resolvedMeta);
    }
  }
}

function endHookCombinator(id, combinedPromise) {
  const entry = activeHookCombinators.get(id);
  activeHookCombinators.delete(id);
  if (
    entry !== undefined &&
    combinedPromise !== null &&
    (typeof combinedPromise === 'object' ||
      typeof combinedPromise === 'function')
  ) {
    hookReactionByPromise.set(combinedPromise, {
      scope: entry.scope,
      source: null,
      derived: combinedPromise,
      deps: entry.deps,
      sources: entry.sources,
      barrierAdmitted: false,
    });
  }
}

function admitHookBarrier(value) {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return;
  }
  const promiseQueue = [value];
  const visitedPromises = new Set();
  const metaStack = [];
  const visitedMeta = new Set();
  while (promiseQueue.length > 0 || metaStack.length > 0) {
    while (promiseQueue.length > 0) {
      const candidate = promiseQueue.pop();
      if (visitedPromises.has(candidate)) continue;
      visitedPromises.add(candidate);
      admittedHookPromises.add(candidate);
      const found = hookReactionByPromise.get(candidate);
      if (found !== undefined && !visitedMeta.has(found)) {
        metaStack.push(found);
      }
    }
    while (metaStack.length > 0) {
      const current = metaStack.pop();
      if (visitedMeta.has(current)) continue;
      visitedMeta.add(current);
      current.barrierAdmitted = true;
      if (current.source !== null) promiseQueue.push(current.source);
      if (current.derived !== null) promiseQueue.push(current.derived);
      for (const src of current.sources) promiseQueue.push(src);
      for (const dep of current.deps) {
        if (!visitedMeta.has(dep)) metaStack.push(dep);
      }
    }
  }
}

Object.defineProperty(Promise.prototype, 'then', {
  value: function then(onFulfilled, onRejected) {
    const reactionId = registerHookReaction(this);
    if (reactionId === 0) {
      return Reflect.apply(rawHostPromiseThen, this, [onFulfilled, onRejected]);
    }
    const wrapReaction = (fn) => {
      if (typeof fn !== 'function') return fn;
      return function guardedHostHookReaction(...args) {
        if (!canRunHookReaction(reactionId)) return hostNeverSettlingPromise;
        return Reflect.apply(fn, this, args);
      };
    };
    const derived = Reflect.apply(rawHostPromiseThen, this, [
      wrapReaction(onFulfilled),
      wrapReaction(onRejected),
    ]);
    bindHookReactionPromise(reactionId, derived);
    return derived;
  },
  writable: true,
  enumerable: false,
  configurable: true,
});

Object.defineProperty(Promise, 'resolve', {
  value: {
    resolve(value) {
      const resolved = Reflect.apply(rawHostPromiseResolve, this, [value]);
      recordActiveHookCombinatorSource(value, resolved);
      return resolved;
    },
  }.resolve,
  writable: true,
  enumerable: false,
  configurable: true,
});

for (const [name, rawCombinator] of [
  ['all', rawHostPromiseAll],
  ['allSettled', rawHostPromiseAllSettled],
  ['race', rawHostPromiseRace],
  ['any', rawHostPromiseAny],
]) {
  Object.defineProperty(Promise, name, {
    value: {
      [name](iterable) {
        const combinatorId = beginHookCombinator();
        if (combinatorId === 0) {
          return Reflect.apply(rawCombinator, this, [iterable]);
        }
        let result;
        try {
          result = Reflect.apply(rawCombinator, this, [iterable]);
        } finally {
          endHookCombinator(combinatorId, result);
        }
        return result;
      },
    }[name],
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

const hookEventTargetWrappers = new WeakMap();

function eventListenerCapture(options) {
  return typeof options === 'boolean' ? options : Boolean(options?.capture);
}

function eventListenerSlotKey(type, capture) {
  return `${capture ? '1' : '0'}:${String(type)}`;
}

Object.defineProperty(globalThis.EventTarget.prototype, 'addEventListener', {
  value: function addEventListener(type, listener, options) {
    const store = asyncContext.getStore();
    if (
      store?.cellEndHook !== true ||
      listener === null ||
      listener === undefined ||
      (typeof listener !== 'function' && typeof listener !== 'object')
    ) {
      return Reflect.apply(rawEventTargetAddEventListener, this, [
        type,
        listener,
        options,
      ]);
    }
    if (!store.hookActive) return undefined;
    const target = this;
    const capture = eventListenerCapture(options);
    const slotKey = eventListenerSlotKey(type, capture);
    const once =
      typeof options === 'object' && options !== null && Boolean(options.once);
    let bySlot = hookEventTargetWrappers.get(target);
    if (bySlot === undefined) {
      bySlot = new Map();
      hookEventTargetWrappers.set(target, bySlot);
    }
    let byListener = bySlot.get(slotKey);
    if (byListener === undefined) {
      byListener = new WeakMap();
      bySlot.set(slotKey, byListener);
    }
    let entry = byListener.get(listener);
    if (entry === undefined) {
      let cleanup;
      const wrapped = function guardedHookEventListener(...args) {
        if (!store.hookActive) return undefined;
        if (once) {
          byListener.delete(listener);
          store.onClose?.delete(cleanup);
        }
        if (typeof listener === 'function') {
          return Reflect.apply(listener, this, args);
        }
        if (
          typeof listener === 'object' &&
          typeof listener.handleEvent === 'function'
        ) {
          return Reflect.apply(listener.handleEvent, listener, args);
        }
        return undefined;
      };
      cleanup = () => {
        byListener.delete(listener);
        try {
          Reflect.apply(rawEventTargetRemoveEventListener, target, [
            type,
            wrapped,
            { capture },
          ]);
        } catch {
          // Ignore teardown errors on hostile targets.
        }
      };
      entry = { wrapped, cleanup, scope: store };
      byListener.set(listener, entry);
      store.onClose?.add(cleanup);
    }
    return Reflect.apply(rawEventTargetAddEventListener, this, [
      type,
      entry.wrapped,
      options,
    ]);
  },
  writable: true,
  enumerable: true,
  configurable: true,
});

Object.defineProperty(globalThis.EventTarget.prototype, 'removeEventListener', {
  value: function removeEventListener(type, listener, options) {
    if (
      listener !== null &&
      listener !== undefined &&
      (typeof listener === 'function' || typeof listener === 'object')
    ) {
      const bySlot = hookEventTargetWrappers.get(this);
      if (bySlot !== undefined) {
        const capture = eventListenerCapture(options);
        const slotKey = eventListenerSlotKey(type, capture);
        const byListener = bySlot.get(slotKey);
        const entry = byListener?.get(listener);
        if (entry !== undefined) {
          byListener.delete(listener);
          entry.scope.onClose?.delete(entry.cleanup);
          Reflect.apply(rawEventTargetRemoveEventListener, this, [
            type,
            entry.wrapped,
            { capture },
          ]);
        }
      }
    }
    return Reflect.apply(rawEventTargetRemoveEventListener, this, [
      type,
      listener,
      options,
    ]);
  },
  writable: true,
  enumerable: true,
  configurable: true,
});

const MAX_TEXT_EVENT_CHARS = 8 * 1024 * 1024;
const MAX_RAW_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_RAW_TEXT_EVENTS = 128 * 1024;
// The host rejects a terminal frame that carries more (protocol.ts).
const MAX_DROPPED_TAGS = 64;
const MAX_EAGER_OVERFLOW_ADVISORIES = 5;
const MAX_ERROR_CHARS = 256 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_BASE64_IMAGE_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_PERCENT_ENCODED_IMAGE_CHARS = MAX_IMAGE_BYTES * 3;
const MAX_RAW_IMAGES = 64;
const MAX_RAW_IMAGE_CHARS = 128 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'buffer',
).get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'byteOffset',
).get;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'byteLength',
).get;

let config = null;
let generation = 0;
let untrustedContext = null;
let loader = null;
let bindings = new Map();
let activeExec = null;
let activeManagedIo = null;
let operationChain = Promise.resolve();
let shuttingDown = false;
let pendingCancelExecId = null;

const cellEndHooks = new Set();
const imageFilters = new Map();
const MAX_CELL_END_HOOKS = 32;
const MAX_IMAGE_FILTERS = 32;
const timers = new Map();
/** Upper bound on concurrently live sandbox timers (see scheduleTimer). */
const MAX_LIVE_TIMERS = 1024;
/** Unhandled rejections that surfaced between cells, reported on the next one. */
const lateRejections = [];
const MAX_LATE_REJECTIONS = 32;
let nextTimerId = 1;

function send(frame) {
  if (shuttingDown && frame.type !== 'fatal') return;
  try {
    protocolOutput.write(`${JSON.stringify(frame)}\n`);
  } catch {
    process.exit(0);
  }
}

function capText(value, limit = MAX_TEXT_EVENT_CHARS) {
  const text = String(value);
  if (text.length <= limit) return text;
  return (
    text.slice(0, limit) +
    `\n… [node_repl event truncated ${text.length - limit} characters]`
  );
}

function currentExecId() {
  const store = asyncContext.getStore();
  return store && store.hookActive !== false && typeof store.execId === 'string'
    ? store.execId
    : null;
}

function describeThrown(error) {
  if (error && typeof error === 'object') {
    let name = 'Error';
    let message = '';
    let stack;
    let code;
    let details;
    try {
      if (typeof error.name === 'string') name = error.name;
    } catch {
      // Keep the default name.
    }
    try {
      message =
        typeof error.message === 'string' ? error.message : String(error);
    } catch {
      message = '[unreadable thrown value]';
    }
    try {
      if (typeof error.stack === 'string') stack = error.stack;
    } catch {
      // Stack is optional.
    }
    try {
      const value = Object.getOwnPropertyDescriptor(error, 'code')?.value;
      if (typeof value === 'string') code = capText(value, 256);
      const detail = Object.getOwnPropertyDescriptor(error, 'details')?.value;
      if (detail !== undefined) {
        details = capText(
          inspect(detail, {
            depth: 4,
            maxArrayLength: 10,
            maxStringLength: 256,
            customInspect: false,
            getters: false,
            breakLength: Infinity,
            compact: true,
          }),
          4096,
        );
      }
    } catch {
      // Optional diagnostics must not replace the original failure.
    }
    return {
      name: capText(name, 1024),
      message: capText(message, MAX_ERROR_CHARS),
      stack: stack ? capText(stack, MAX_ERROR_CHARS) : undefined,
      code,
      details,
    };
  }
  return {
    name: 'Error',
    message: capText(
      `Thrown non-Error value: ${String(error)}`,
      MAX_ERROR_CHARS,
    ),
  };
}

class CellCancelledError extends Error {
  constructor() {
    super('Execution was cancelled.');
    this.name = 'AbortError';
  }
}

function formatValue(value) {
  if (typeof value === 'string') return value;
  if (utilTypes.isNativeError(value)) {
    let name = 'Error';
    let message = '';
    try {
      if (typeof value.name === 'string' && value.name) name = value.name;
    } catch {
      // Keep the default name.
    }
    try {
      message = typeof value.message === 'string' ? value.message : '';
    } catch {
      message = '[unreadable]';
    }
    return `${name}: ${message}`;
  }
  try {
    return inspect(value, {
      colors: false,
      compact: true,
      breakLength: Infinity,
      customInspect: false,
      getters: false,
    });
  } catch (error) {
    return `[Uninspectable: ${describeThrown(error).message}]`;
  }
}

function formatArgs(args) {
  if (!Array.isArray(args)) return formatValue(args);
  let formatted = '';
  for (let index = 0; index < args.length; index++) {
    if (index > 0) formatted += ' ';
    formatted += formatValue(args[index]);
  }
  return formatted;
}

function outputTag(meta) {
  if (meta === undefined) return undefined;
  const tag = JSON.parse(meta)?.tag;
  if (tag === undefined) return undefined;
  if (
    tag?.source !== 'cua.state' ||
    typeof tag.app !== 'string' ||
    tag.app.length === 0 ||
    tag.app.length > 1024
  ) {
    throw new TypeError('invalid output tag');
  }
  return { source: 'cua.state', app: tag.app };
}

function recordDroppedTag(tag) {
  if (!tag) return;
  const tags = activeExec.droppedTags;
  tags.delete(tag.app);
  tags.set(tag.app, tag);
  if (tags.size > MAX_DROPPED_TAGS) tags.delete(tags.keys().next().value);
}

// The first overflowed advisories still leave at once, so a kernel killed
// before its terminal frame has already delivered every item a reader sees.
function retainOverflowAdvisory(exec, advisory) {
  if (exec.overflowAdvisoryFrames < MAX_EAGER_OVERFLOW_ADVISORIES) {
    exec.overflowAdvisoryFrames += 1;
    send({
      type: 'output',
      execId: exec.execId,
      kind: 'write',
      text: '',
      advisory,
    });
    return;
  }
  const pending = exec.pendingAdvisory;
  exec.pendingAdvisory = {
    items: [...(pending?.items ?? []), ...advisory.items].slice(0, 5),
    count: Math.min(
      Number.MAX_SAFE_INTEGER,
      (pending?.count ?? 0) + advisory.count,
    ),
  };
}

function flushPendingAdvisory(exec) {
  if (!exec.pendingAdvisory) return;
  send({
    type: 'output',
    execId: exec.execId,
    kind: 'write',
    text: '',
    advisory: exec.pendingAdvisory,
  });
  exec.pendingAdvisory = null;
}

function outputAdvisory(meta) {
  if (meta === undefined) return undefined;
  const value = JSON.parse(meta)?.advisory;
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== 2 ||
    !Array.isArray(value.items) ||
    value.items.length === 0 ||
    value.items.length > 5 ||
    !value.items.every(
      (item) =>
        typeof item === 'string' && item.length > 0 && item.length <= 512,
    ) ||
    !Number.isSafeInteger(value.count) ||
    value.count < value.items.length
  )
    throw new TypeError('invalid output advisory');
  return { items: value.items, count: value.count };
}

function emitText(kind, level, text, meta) {
  const execId = currentExecId();
  if (!activeExec || activeExec.execId !== execId) return;
  const tag = outputTag(meta);
  const advisory = outputAdvisory(meta);
  if (advisory && (tag || kind !== 'write' || String(text).length > 4096))
    throw new TypeError('invalid advisory output');
  const retainAdvisory = () => {
    if (advisory) retainOverflowAdvisory(activeExec, advisory);
  };
  if (
    activeExec.textEventCount >= MAX_RAW_TEXT_EVENTS ||
    activeExec.rawTextBytes >= MAX_RAW_TEXT_BYTES
  ) {
    activeExec.rawTextTruncated = true;
    recordDroppedTag(tag);
    retainAdvisory();
    return;
  }
  const original = String(text);
  let kept = capText(original);
  if (original.length > MAX_TEXT_EVENT_CHARS) {
    activeExec.rawTextTruncated = true;
    recordDroppedTag(tag);
  }
  const remaining = MAX_RAW_TEXT_BYTES - activeExec.rawTextBytes;
  const bytes = Buffer.byteLength(kept, 'utf8');
  if (bytes > remaining) {
    if (advisory) {
      activeExec.rawTextTruncated = true;
      retainAdvisory();
      return;
    }
    kept = new StringDecoder('utf8').write(
      Buffer.from(kept, 'utf8').subarray(0, remaining),
    );
    activeExec.rawTextTruncated = true;
    recordDroppedTag(tag);
  }
  activeExec.textEventCount += 1;
  activeExec.rawTextBytes += Buffer.byteLength(kept, 'utf8');
  send({
    type: 'output',
    execId,
    kind,
    ...(level ? { level } : {}),
    text: kept,
    ...(tag ? { tag } : {}),
    ...(advisory ? { advisory } : {}),
  });
}

function isUnder(child, parent) {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

function sameCanonicalPath(left, right) {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function resolveReadableFile(filePath) {
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    return null;
  }
  const allowed = config.readableRoots.some((root) => {
    try {
      const currentRoot = fs.realpathSync(root);
      return sameCanonicalPath(root, currentRoot) && isUnder(real, currentRoot);
    } catch {
      return false;
    }
  });
  return allowed ? real : null;
}

function sniffImageMime(buffer) {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function resolveImagePayload(payload) {
  let buffer;
  let declaredMime = null;
  if (payload && payload.kind === 'bytes') {
    const bytes = payload.bytes;
    if (!utilTypes.isUint8Array(bytes)) {
      throw new Error('emitImage bytes must be a Uint8Array');
    }
    const arrayBuffer = Reflect.apply(TYPED_ARRAY_BUFFER_GETTER, bytes, []);
    const byteOffset = Reflect.apply(TYPED_ARRAY_BYTE_OFFSET_GETTER, bytes, []);
    const byteLength = Reflect.apply(TYPED_ARRAY_BYTE_LENGTH_GETTER, bytes, []);
    buffer = Buffer.from(arrayBuffer, byteOffset, byteLength);
    // Normalize like the data: URL branch below — MIME types are
    // case-insensitive (RFC 6838), so `Image/PNG` must behave identically here.
    declaredMime =
      typeof payload.mimeType === 'string'
        ? payload.mimeType.toLowerCase()
        : null;
  } else if (payload && payload.kind === 'url') {
    const value = String(payload.url);
    if (value.startsWith('data:')) {
      if (value.length > MAX_PERCENT_ENCODED_IMAGE_CHARS + 128) {
        throw new Error(`image exceeds ${MAX_IMAGE_BYTES} bytes`);
      }
      const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(value);
      if (!match) throw new Error('malformed data URL');
      if (match[2] && match[3].length > MAX_BASE64_IMAGE_CHARS) {
        throw new Error(`image exceeds ${MAX_IMAGE_BYTES} bytes`);
      }
      declaredMime = match[1].toLowerCase();
      if (match[2]) {
        const encoded = match[3];
        if (
          encoded.length === 0 ||
          encoded.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
        ) {
          throw new Error('malformed base64 data URL');
        }
        buffer = Buffer.from(encoded, 'base64');
      } else {
        buffer = Buffer.from(decodeURIComponent(match[3]), 'utf8');
      }
    } else if (value.startsWith('file:')) {
      let filePath;
      try {
        filePath = fileURLToPath(new URL(value));
      } catch {
        throw new Error('malformed file URL');
      }
      const readableFile = resolveReadableFile(filePath);
      if (!readableFile) {
        throw new Error(
          'emitImage file URLs are restricted to the workspace and session temp directory',
        );
      }
      const stat = fs.statSync(readableFile);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) {
        throw new Error(
          `image exceeds ${MAX_IMAGE_BYTES} bytes or is not a file`,
        );
      }
      buffer = fs.readFileSync(readableFile);
    } else {
      throw new Error('emitImage URL must use the data: or file: scheme');
    }
  } else {
    throw new Error('unsupported emitImage payload');
  }

  if (buffer.length === 0) throw new Error('emitImage received empty bytes');
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(`image exceeds ${MAX_IMAGE_BYTES} bytes`);
  }
  const sniffed = sniffImageMime(buffer);
  if (!sniffed) throw new Error('emitImage supports PNG, JPEG, and WebP only');
  if (declaredMime) {
    if (!IMAGE_MIME_TYPES.has(declaredMime)) {
      throw new Error(`unsupported declared image MIME: ${declaredMime}`);
    }
    if (declaredMime !== sniffed) {
      throw new Error(
        `image bytes are ${sniffed} but the payload declares ${declaredMime}`,
      );
    }
  }
  return {
    data: buffer.toString('base64'),
    mimeType: sniffed,
    ...(typeof payload.metadata === 'string'
      ? { metadata: payload.metadata }
      : {}),
  };
}

function scheduleTimer(callback, delay, repeat, immediate = false) {
  const store = asyncContext.getStore();
  if (store?.cellEndHook === true && !store.hookActive) {
    return nextTimerId++;
  }
  const execId = currentExecId();
  const scope = store ?? { execId };
  // Timers outlive the cell that armed them (deliberately — polling across
  // cells is useful), so an unbounded count would let one botched loop
  // permanently saturate this session's event loop. Cap the number of LIVE
  // timers; cancelled/fired one-shots free their slot.
  if (timers.size >= MAX_LIVE_TIMERS) {
    throw new Error(
      `node_repl allows at most ${MAX_LIVE_TIMERS} live timers; clear existing timers or call node_repl_reset`,
    );
  }
  const timerId = nextTimerId++;
  const numericDelay =
    typeof delay === 'number' && Number.isFinite(delay) ? delay : 0;
  const safeDelay = Math.max(0, Math.min(numericDelay, 2 ** 31 - 1));
  let cancelHookTimer = null;
  const invoke = () => {
    if (scope.cellEndHook === true && !scope.hookActive) {
      cancelTimer(timerId);
      return;
    }
    if (!repeat) {
      timers.delete(timerId);
      if (cancelHookTimer) scope.timers?.delete(cancelHookTimer);
    }
    asyncContext.run(scope, () => {
      try {
        callback();
      } catch (error) {
        emitText('console', 'error', describeThrown(error).message);
      }
    });
  };
  const handle = immediate
    ? hostSetImmediate(invoke)
    : repeat
      ? hostSetInterval(invoke, safeDelay)
      : hostSetTimeout(invoke, safeDelay);
  if (scope.cellEndHook === true && scope.timers) {
    cancelHookTimer = () => cancelTimer(timerId);
    scope.timers.add(cancelHookTimer);
  }
  timers.set(timerId, {
    handle,
    repeat: Boolean(repeat && !immediate),
    immediate: Boolean(immediate),
    execId,
    hookScope: scope.cellEndHook === true ? scope : null,
    cancelHookTimer,
  });
  return timerId;
}

function cancelTimer(timerId) {
  if (typeof timerId !== 'number' || !Number.isSafeInteger(timerId)) return;
  const record = timers.get(timerId);
  if (!record) return;
  timers.delete(timerId);
  if (record.cancelHookTimer) {
    record.hookScope?.timers?.delete(record.cancelHookTimer);
  }
  if (record.immediate) hostClearImmediate(record.handle);
  else if (record.repeat) hostClearInterval(record.handle);
  else hostClearTimeout(record.handle);
}

function clearAllTimers() {
  for (const [timerId] of timers) cancelTimer(timerId);
}

function clearTimersForExec(execId) {
  for (const [timerId, timer] of timers) {
    if (timer.execId === execId) cancelTimer(timerId);
  }
}

/**
 * An admitted desktop call is native work already dispatched: a cancelled cell
 * stays open until it ends, and the host tears the kernel down if it never does.
 */
/** Every gated Computer Use call is admitted here before it dispatches. */
function gatedInvoke(method, payload, options) {
  if (inCellEndHook())
    return Promise.reject(cellEndHookRefusal('Computer Use'));
  return desktopHost.invoke(method, payload, options);
}

function trackDesktopCall(value) {
  const exec = activeExec;
  if (exec !== null && currentExecId() === exec.execId)
    trackCancellationBarrier(exec, value);
}

/** True for a cell-end hook and every continuation or timer it armed. */
function inCellEndHook() {
  return asyncContext.getStore()?.cellEndHook === true;
}

function cellEndHookRefusal(subject) {
  const ErrorCtor = untrustedContext
    ? vm.runInContext('Error', untrustedContext)
    : Error;
  const error = new ErrorCtor(
    `Cell-end hooks can only report; ${subject} is unavailable to them.`,
  );
  error.code = 'CAPABILITY_UNAVAILABLE';
  return error;
}

function guardHookContinuation(scope, value) {
  return asyncContext.run(null, () => {
    const awaited = Promise.resolve(value);
    return new Promise((resolve, reject) => {
      let settled = false;
      let closed = !scope.hookActive;
      const settle = (callback, result) => {
        if (settled || closed || !scope.hookActive) return;
        settled = true;
        scope.onClose?.delete(onClose);
        asyncContext.run(scope, () => callback(result));
      };
      const onClose = () => {
        closed = true;
        scope.onClose?.delete(onClose);
      };
      if (!closed) {
        scope.onClose?.add(onClose);
      }
      void Reflect.apply(rawHostPromiseThen, awaited, [
        (result) => settle(resolve, result),
        (error) => settle(reject, error),
      ]);
    });
  });
}

async function ensureCellDesktopLease() {
  const exec = activeExec;
  if (inCellEndHook()) throw cellEndHookRefusal('Computer Use');
  if (
    exec === null ||
    currentExecId() !== exec.execId ||
    exec.cancelRequested
  ) {
    throw desktopError(
      'CAPABILITY_UNAVAILABLE',
      'Start a JavaScript cell before using Computer Use.',
    );
  }
  const grant = await desktopHost.invoke('ensureCellLease', {
    execId: exec.execId,
  });
  if (activeExec !== exec || exec.cancelRequested)
    throw desktopError(
      'DEADLINE_EXPIRED',
      'The desktop request was cancelled.',
    );
  desktopHost.setCellLease(grant.lease);
  return grant.lease.leaseId;
}

function desktopError(code, message, extra) {
  const ErrorConstructor =
    untrustedContext === null
      ? Error
      : vm.runInContext('Error', untrustedContext);
  return Object.assign(new ErrorConstructor(message), extra, { code });
}

function trackCancellationBarrier(exec, value) {
  if (activeExec !== exec) return value;
  const fromHook = inCellEndHook();
  if (fromHook) {
    admitHookBarrier(value);
  }
  // A hook's own budget ends before its dispatched work may; the cell result
  // waits for these separately so nothing it started outlives the cell.
  const sets = fromHook
    ? [exec.cancellationBarriers, exec.hookBarriers]
    : [exec.cancellationBarriers];
  let barrier;
  const release = () => {
    for (const set of sets) set.delete(barrier);
  };
  barrier = asyncContext.run(null, () => {
    const wrapped = Promise.resolve(value);
    void Reflect.apply(rawHostPromiseThen, wrapped, [release, release]);
    return wrapped;
  });
  for (const set of sets) set.add(barrier);
  // The callee must receive the real terminal value so it can classify an
  // already-dispatched operation as committed, refused, or failed. The cell
  // transform independently guards the caller's `await`, preventing user code
  // from continuing after cancellation while the kernel drains this barrier.
  return barrier;
}

function guardCancellationContinuation(exec, value) {
  const store = asyncContext.getStore();
  if (store?.cellEndHook === true) {
    return guardHookContinuation(store, value);
  }
  const awaited = Promise.resolve(value);
  return new Promise((resolve, reject) => {
    let settled = false;
    let cancelled = false;
    const settle = (callback, result) => {
      if (settled || cancelled) return;
      settled = true;
      exec.abortController.signal.removeEventListener('abort', onAbort);
      callback(result);
    };
    // Do not reject into user code: a cell could catch that rejection and run
    // catch/finally side effects after the host had reported cancellation.
    // Leaving only this guarded continuation pending makes cancellation
    // uncatchable while the outer execution controller settles the cell.
    const onAbort = () => {
      cancelled = true;
      exec.abortController.signal.removeEventListener('abort', onAbort);
    };
    if (exec.cancelRequested) {
      onAbort();
    } else {
      exec.abortController.signal.addEventListener('abort', onAbort, {
        once: true,
      });
    }
    void awaited.then(
      (result) => settle(resolve, result),
      (error) => settle(reject, error),
    );
  });
}

function guardAsyncIterable(exec, iterable) {
  const asyncFactory = iterable?.[Symbol.asyncIterator];
  const syncFactory = iterable?.[Symbol.iterator];
  const factory = asyncFactory ?? syncFactory;
  if (typeof factory !== 'function') return iterable;
  return {
    [Symbol.asyncIterator]() {
      const iterator = factory.call(iterable);
      const guarded = {
        next: (...args) =>
          guardCancellationContinuation(exec, iterator.next(...args)),
      };
      if (typeof iterator.return === 'function') {
        guarded.return = (...args) =>
          guardCancellationContinuation(exec, iterator.return(...args));
      }
      if (typeof iterator.throw === 'function') {
        guarded.throw = (...args) =>
          guardCancellationContinuation(exec, iterator.throw(...args));
      }
      return guarded;
    },
  };
}

// A successful cell may intentionally leave an async timer callback behind.
// Its transformed `await` still reads nodeRepl.signal after the originating
// cell has finished, when there is no active execution to cancel. Return a
// real, never-aborted signal whose guard helpers are transparent in that
// state, rather than breaking persistent background work with an undefined
// signal. Its properties are immutable just like the per-cell helpers below.
const idleSignal = new globalThis.AbortController().signal;
Object.defineProperty(idleSignal, 'waitUntil', {
  value: (value) => Promise.resolve(value),
});
Object.defineProperty(idleSignal, 'guardAwait', {
  value: (value) => {
    const store = asyncContext.getStore();
    if (store?.cellEndHook === true) {
      return guardHookContinuation(store, value);
    }
    return Promise.resolve(value);
  },
});
Object.defineProperty(idleSignal, 'guardAsyncIterable', {
  value: (value) => {
    const store = asyncContext.getStore();
    if (store?.cellEndHook === true) {
      return guardAsyncIterable(null, value);
    }
    return value;
  },
});
Object.freeze(idleSignal);

// Trusted builtins captured before any user code can replace them.
const trustedCpuUsage = process.cpuUsage.bind(process);
const trustedMemoryUsage = process.memoryUsage.bind(process);
const trustedHeapStatistics = v8.getHeapStatistics.bind(v8);

function usageObservation() {
  try {
    const cpu = trustedCpuUsage();
    const totalMicros = cpu.user + cpu.system;
    if (!Number.isFinite(totalMicros) || totalMicros < 0) return null;
    const cpuMs = Math.floor(totalMicros / 1000);
    const memory = trustedMemoryUsage();
    const rssBytes = Math.floor(memory.rss);
    if (
      !Number.isSafeInteger(cpuMs) ||
      cpuMs < 0 ||
      !Number.isSafeInteger(rssBytes) ||
      rssBytes < 0
    ) {
      return null;
    }
    return { rssBytes, cpuMs, openHandles: null };
  } catch {
    return null;
  }
}

function heapStatus() {
  const memory = trustedMemoryUsage();
  const heap = trustedHeapStatistics();
  return {
    pid: process.pid,
    generation,
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    heapTotalBytes: memory.heapTotal,
    heapLimitBytes: heap.heap_size_limit,
    externalBytes: memory.external,
    arrayBuffersBytes: memory.arrayBuffers,
  };
}

const BOOTSTRAP_SOURCE =
  `'use strict';\nconst managedIo = (${createManagedIoFacade.toString()})(bridge);\n` +
  String.raw`
'use strict';

const intrinsicArrayBuffer = ArrayBuffer;
const intrinsicError = Error;
const intrinsicTypeError = TypeError;
const intrinsicPromise = Promise;
const intrinsicPromiseThen = Promise.prototype.then;
const intrinsicPromiseResolve = Promise.resolve;
const intrinsicPromiseAll = Promise.all;
const intrinsicPromiseAllSettled = Promise.allSettled;
const intrinsicPromiseRace = Promise.race;
const intrinsicPromiseAny = Promise.any;
const intrinsicUint8Array = Uint8Array;
const intrinsicWeakSet = WeakSet;
const intrinsicString = String;
const intrinsicNumber = Number;
const intrinsicObjectFreeze = Object.freeze;
const intrinsicObjectGetOwnPropertyNames = Object.getOwnPropertyNames;
const intrinsicObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const intrinsicObjectDefineProperty = Object.defineProperty;
const intrinsicObjectDefineProperties = Object.defineProperties;
const intrinsicArrayBufferIsView = ArrayBuffer.isView;
const intrinsicJSONParse = JSON.parse;
const intrinsicJSONStringify = JSON.stringify;
const intrinsicReflectApply = Reflect.apply;
const intrinsicWeakSetHas = WeakSet.prototype.has;
const intrinsicWeakSetAdd = WeakSet.prototype.add;
const neverSettlingSandboxPromise = new intrinsicPromise(function () {});

intrinsicObjectDefineProperty(intrinsicPromise.prototype, 'then', {
  value: function then(onFulfilled, onRejected) {
    const reactionId = bridge.registerHookReaction(this);
    if (reactionId === 0) {
      return intrinsicReflectApply(intrinsicPromiseThen, this, [
        onFulfilled,
        onRejected,
      ]);
    }
    const wrapReaction = (fn) => {
      if (typeof fn !== 'function') return fn;
      return function guardedSandboxHookReaction(...args) {
        if (!bridge.canRunHookReaction(reactionId)) {
          return neverSettlingSandboxPromise;
        }
        return intrinsicReflectApply(fn, this, args);
      };
    };
    const derived = intrinsicReflectApply(intrinsicPromiseThen, this, [
      wrapReaction(onFulfilled),
      wrapReaction(onRejected),
    ]);
    bridge.bindHookReactionPromise(reactionId, derived);
    return derived;
  },
  writable: true,
  enumerable: false,
  configurable: true,
});

intrinsicObjectDefineProperty(intrinsicPromise, 'resolve', {
  value: {
    resolve(value) {
      const resolved = intrinsicReflectApply(intrinsicPromiseResolve, this, [
        value,
      ]);
      bridge.recordActiveHookCombinatorSource(value, resolved);
      return resolved;
    },
  }.resolve,
  writable: true,
  enumerable: false,
  configurable: true,
});

for (const [combinatorName, rawCombinator] of [
  ['all', intrinsicPromiseAll],
  ['allSettled', intrinsicPromiseAllSettled],
  ['race', intrinsicPromiseRace],
  ['any', intrinsicPromiseAny],
]) {
  intrinsicObjectDefineProperty(intrinsicPromise, combinatorName, {
    value: {
      [combinatorName](iterable) {
        const combinatorId = bridge.beginHookCombinator();
        if (combinatorId === 0) {
          return intrinsicReflectApply(rawCombinator, this, [iterable]);
        }
        let result;
        try {
          result = intrinsicReflectApply(rawCombinator, this, [iterable]);
        } finally {
          bridge.endHookCombinator(combinatorId, result);
        }
        return result;
      },
    }[combinatorName],
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

function bridgeError(error) {
  let message = 'host bridge failed';
  try {
    message = intrinsicString(error && error.message ? error.message : error);
  } catch {}
  return new intrinsicError(message);
}

function deepFreeze(value, seen) {
  if (value && (typeof value === 'object' || typeof value === 'function')) {
    if (!seen) seen = new intrinsicWeakSet();
    if (intrinsicReflectApply(intrinsicWeakSetHas, seen, [value])) return value;
    intrinsicReflectApply(intrinsicWeakSetAdd, seen, [value]);
    const keys = intrinsicObjectGetOwnPropertyNames(value);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      const descriptor = intrinsicObjectGetOwnPropertyDescriptor(value, key);
      if (descriptor && 'value' in descriptor) deepFreeze(descriptor.value, seen);
    }
    intrinsicObjectFreeze(value);
  }
  return value;
}

const runtime = {
  cwd: intrinsicString(metadata.cwd),
  homeDir: intrinsicString(metadata.homeDir),
  tmpDir: intrinsicString(metadata.tmpDir),
  write(value, meta) {
    try {
      bridge.emitText('write', null, bridge.formatValue(value), intrinsicJSONStringify(meta));
    } catch (error) {
      throw bridgeError(error);
    }
  },
  async emitImage(image, meta) {
    let payload;
    if (typeof image === 'string') {
      payload = { kind: 'url', url: image };
    } else if (intrinsicArrayBufferIsView(image)) {
      payload = { kind: 'bytes', bytes: image, mimeType: null };
    } else if (image instanceof intrinsicArrayBuffer) {
      payload = {
        kind: 'bytes',
        bytes: new intrinsicUint8Array(image),
        mimeType: null,
      };
    } else if (image && typeof image === 'object' && 'bytes' in image) {
      const bytes = image.bytes;
      let metadata = null;
      if ('metadata' in image && image.metadata !== undefined) {
        metadata = intrinsicJSONStringify(image.metadata);
        if (typeof metadata !== 'string') {
          throw new TypeError('emitImage metadata must be JSON-serializable');
        }
      }
      payload = {
        kind: 'bytes',
        bytes: intrinsicArrayBufferIsView(bytes)
          ? bytes
          : new intrinsicUint8Array(bytes),
        mimeType: typeof image.mimeType === 'string' ? image.mimeType : null,
        metadata,
      };
    } else {
      throw new TypeError('unsupported emitImage input');
    }
    try {
      await bridge.emitImage(payload, intrinsicJSONStringify(meta));
    } catch (error) {
      throw bridgeError(error);
    }
  },
  getHeapStatus() {
    let raw;
    try {
      raw = intrinsicJSONParse(bridge.heapStatus());
    } catch (error) {
      throw bridgeError(error);
    }
    return deepFreeze({
      pid: intrinsicNumber(raw.pid),
      generation: intrinsicNumber(raw.generation),
      rssBytes: intrinsicNumber(raw.rssBytes),
      heapUsedBytes: intrinsicNumber(raw.heapUsedBytes),
      heapTotalBytes: intrinsicNumber(raw.heapTotalBytes),
      heapLimitBytes: intrinsicNumber(raw.heapLimitBytes),
      externalBytes: intrinsicNumber(raw.externalBytes),
      arrayBuffersBytes: intrinsicNumber(raw.arrayBuffersBytes),
    });
  },
  get signal() {
    return bridge.currentSignal();
  },
  get io() {
    return managedIo;
  },
  process: deepFreeze({
    tree: async (spec) =>
      deepFreeze(
        await bridge.processTree(spec === undefined ? {} : spec),
      ),
  }),
  desktop: (() => {
    const call = (method, spec) =>
      bridge.desktopCall(method, spec === undefined ? {} : spec);
    return deepFreeze({
      acquire: (spec) => call('acquire', spec),
      renew: (spec) => call('renew', spec),
      status: (spec) => call('status', spec === undefined ? {} : spec),
      release: (spec) => call('release', spec),
      handoff: (spec) => call('handoff', spec),
      pause: (spec) => call('pause', spec),
      async withLease(spec, run) {
        const lease = await call('acquire', spec);
        try {
          return await run(lease);
        } finally {
          try {
            await call('release', { leaseId: lease.leaseId });
          } catch {}
        }
      },
    });
  })(),
};

intrinsicObjectDefineProperties(runtime, {
  [Symbol.for('qwen.nodeRepl.cellEnd')]: {
    value: (hook) => {
      let dispose;
      try { dispose = bridge.registerCellEnd(hook); }
      catch (error) { throw bridgeError(error); }
      return deepFreeze(() => {
        try { dispose(); }
        catch (error) { throw bridgeError(error); }
      });
    },
  },
  [Symbol.for('qwen.nodeRepl.imageFilter')]: {
    value: (filter) => {
      if (typeof filter !== 'function') throw new TypeError('image filter must be a function');
      let dispose;
      try {
        dispose = bridge.registerImageFilter(
          filter,
          (bytes, meta) => filter(new intrinsicUint8Array(bytes), intrinsicJSONParse(meta)),
        );
      } catch (error) { throw bridgeError(error); }
      return deepFreeze(() => {
        try { dispose(); }
        catch (error) { throw bridgeError(error); }
      });
    },
  },
  [Symbol.for('qwen.nodeRepl.cell')]: {
    get: () => deepFreeze(intrinsicJSONParse(bridge.cellInfo())),
  },
});
deepFreeze(runtime);

const consoleObject = {};
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  consoleObject[level] = function (...args) {
    try {
      bridge.emitText('console', level, bridge.formatArgs(args));
    } catch (error) {
      throw bridgeError(error);
    }
  };
}
deepFreeze(consoleObject);

function setTimeoutWrapper(callback, delay, ...args) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  try {
    return bridge.scheduleTimer(function invokeTimerCallback() {
      return intrinsicReflectApply(callback, undefined, args);
    }, intrinsicNumber(delay), false);
  } catch (error) {
    throw bridgeError(error);
  }
}
function setIntervalWrapper(callback, delay, ...args) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  try {
    return bridge.scheduleTimer(function invokeTimerCallback() {
      return intrinsicReflectApply(callback, undefined, args);
    }, intrinsicNumber(delay), true);
  } catch (error) {
    throw bridgeError(error);
  }
}
function setImmediateWrapper(callback, ...args) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  try {
    return bridge.scheduleTimer(function invokeImmediateCallback() {
      return intrinsicReflectApply(callback, undefined, args);
    }, 0, false, true);
  } catch (error) {
    throw bridgeError(error);
  }
}
function queueMicrotaskWrapper(callback) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  bridge.scheduleMicrotask(callback);
}
function clearTimerWrapper(timerId) {
  try {
    bridge.cancelTimer(intrinsicNumber(timerId));
  } catch (error) {
    throw bridgeError(error);
  }
}

intrinsicObjectDefineProperties(globalThis, {
  nodeRepl: { value: runtime, enumerable: true },
  console: { value: consoleObject, enumerable: true },
  setTimeout: { value: setTimeoutWrapper, enumerable: true },
  setInterval: { value: setIntervalWrapper, enumerable: true },
  clearTimeout: { value: clearTimerWrapper, enumerable: true },
  clearInterval: { value: clearTimerWrapper, enumerable: true },
  setImmediate: {
    value: setImmediateWrapper,
    writable: true,
    enumerable: true,
    configurable: true,
  },
  clearImmediate: {
    value: clearTimerWrapper,
    writable: true,
    enumerable: true,
    configurable: true,
  },
  queueMicrotask: {
    value: queueMicrotaskWrapper,
    writable: true,
    enumerable: true,
    configurable: true,
  },
});

`;

function createContext(name) {
  const context = vm.createContext(Object.create(null), {
    name,
    codeGeneration: { strings: false, wasm: false },
  });
  context.globalThis = context;
  context.global = context;
  context.Buffer = Buffer;
  context.URL = URL;
  context.URLSearchParams = URLSearchParams;
  context.TextEncoder = TextEncoder;
  context.TextDecoder = TextDecoder;
  context.AbortController = globalThis.AbortController;
  context.AbortSignal = globalThis.AbortSignal;
  context.structuredClone = globalThis.structuredClone;
  context.fetch = globalThis.fetch;
  context.Headers = globalThis.Headers;
  context.Request = globalThis.Request;
  context.Response = globalThis.Response;
  context.performance = performance;
  context.crypto = webcrypto;
  context.atob = (data) => Buffer.from(data, 'base64').toString('binary');
  context.btoa = (data) => Buffer.from(data, 'binary').toString('base64');
  const bridge = Object.freeze({
    emitText,
    formatValue,
    formatArgs,
    emitImage(payload, meta) {
      const execId = currentExecId();
      if (!activeExec || activeExec.execId !== execId) return;
      const image = resolveImagePayload(payload);
      const tag = outputTag(meta);
      if (
        activeExec.imageCount >= MAX_RAW_IMAGES ||
        image.data.length > MAX_RAW_IMAGE_CHARS - activeExec.imageChars
      ) {
        activeExec.imagesDropped += 1;
        recordDroppedTag(tag);
        return;
      }
      if (imageFilters.size > 0) {
        const bytes = Buffer.from(image.data, 'base64');
        const filterMeta = JSON.stringify(tag ? { tag } : null);
        for (const filter of [...imageFilters.values()]) {
          if (filter(bytes, filterMeta) === false) return;
        }
      }
      activeExec.imageCount += 1;
      activeExec.imageChars += image.data.length;
      send({ type: 'image', execId, ...image, ...(tag ? { tag } : {}) });
    },
    registerCellEnd(hook) {
      if (typeof hook !== 'function')
        throw new TypeError('cell end hook must be a function');
      if (!cellEndHooks.has(hook) && cellEndHooks.size >= MAX_CELL_END_HOOKS) {
        throw new Error(
          `node_repl allows at most ${MAX_CELL_END_HOOKS} cell-end hooks`,
        );
      }
      cellEndHooks.add(hook);
      return () => {
        cellEndHooks.delete(hook);
      };
    },
    registerImageFilter(key, wrappedFilter) {
      if (typeof key !== 'function' || typeof wrappedFilter !== 'function')
        throw new TypeError('image filter must be a function');
      if (!imageFilters.has(key) && imageFilters.size >= MAX_IMAGE_FILTERS) {
        throw new Error(
          `node_repl allows at most ${MAX_IMAGE_FILTERS} image filters`,
        );
      }
      if (!imageFilters.has(key)) {
        imageFilters.set(key, wrappedFilter);
      }
      return () => {
        imageFilters.delete(key);
      };
    },
    cellInfo() {
      return JSON.stringify(
        activeExec?.execId === currentExecId()
          ? {
              id: activeExec.execId,
              droppedTags: activeExec.previousDroppedTags,
            }
          : null,
      );
    },
    heapStatus() {
      return JSON.stringify(heapStatus());
    },
    currentSignal() {
      const store = asyncContext.getStore();
      if (store?.cellEndHook === true) {
        return activeExec?.execId === store.execId
          ? activeExec.abortController.signal
          : idleSignal;
      }
      const execId = currentExecId();
      if (!activeExec || activeExec.execId !== execId) return idleSignal;
      return activeExec.abortController.signal;
    },
    scheduleTimer,
    cancelTimer,
    registerHookReaction,
    bindHookReactionPromise,
    canRunHookReaction,
    beginHookCombinator,
    recordActiveHookCombinatorSource,
    endHookCombinator,
    scheduleMicrotask(callback) {
      const store = asyncContext.getStore();
      if (store?.cellEndHook === true && !store.hookActive) return;
      const scope = store ?? { execId: currentExecId() };
      globalThis.queueMicrotask(() => {
        if (scope.cellEndHook === true && !scope.hookActive) return;
        asyncContext.run(scope, callback);
      });
    },
    managedIoSync(method) {
      try {
        if (inCellEndHook()) {
          const refusal = cellEndHookRefusal('managed I/O');
          return JSON.stringify({
            ok: false,
            error: { code: refusal.code, message: refusal.message },
          });
        }
        if (!activeManagedIo || currentExecId() !== activeExec?.execId) {
          return JSON.stringify({
            ok: false,
            error: {
              code: 'CAPABILITY_UNAVAILABLE',
              message: 'No managed I/O execution is active.',
            },
          });
        }
        return JSON.stringify({
          ok: true,
          result:
            method === 'newRequestId'
              ? activeManagedIo.bridge.newRequestId()
              : activeExec.managedIoLimits,
        });
      } catch (error) {
        return JSON.stringify({
          ok: false,
          error: { code: error.code, message: error.message },
        });
      }
    },
    desktopCall(method, payload) {
      if (inCellEndHook())
        return Promise.reject(cellEndHookRefusal('the desktop lease'));
      // A cancelled or timed-out cell abandons the acquire it is waiting on.
      const exec = activeExec;
      return desktopHost.invoke(
        method,
        payload,
        exec !== null && currentExecId() === exec.execId
          ? { signal: exec.abortController.signal }
          : undefined,
      );
    },
    processTree(spec) {
      if (inCellEndHook())
        return Promise.reject(cellEndHookRefusal('process observation'));
      return callProcessTree(spec);
    },
    async managedIoCall(method, payload) {
      try {
        if (inCellEndHook()) {
          const refusal = cellEndHookRefusal('managed I/O');
          return JSON.stringify({
            ok: false,
            error: { code: refusal.code, message: refusal.message },
          });
        }
        if (!activeManagedIo || currentExecId() !== activeExec?.execId) {
          return JSON.stringify({
            ok: false,
            error: {
              code: 'CAPABILITY_UNAVAILABLE',
              message: 'No managed I/O execution is active.',
            },
          });
        }
        return JSON.stringify(
          await activeManagedIo.callRaw(method, JSON.parse(payload)),
        );
      } catch (error) {
        return JSON.stringify({
          ok: false,
          error: { code: error.code, message: error.message },
        });
      }
    },
  });
  const bootstrap = vm.compileFunction(
    BOOTSTRAP_SOURCE,
    ['bridge', 'metadata'],
    { parsingContext: context, filename: '<node-repl-bootstrap>' },
  );
  bootstrap(bridge, {
    cwd: config.cwd,
    homeDir: config.homeDir,
    tmpDir: config.tmpDir,
  });
  return context;
}

function initialize(message) {
  if (config) throw new Error('kernel was initialized twice');
  if (!Number.isInteger(message.generation) || message.generation < 1) {
    throw new Error('invalid kernel generation');
  }
  generation = message.generation;
  config = {
    cwd: String(message.cwd),
    homeDir: String(message.homeDir),
    tmpDir: String(message.tmpDir),
    preloadCua: message.preloadCua === true,
    desktopLease: message.desktopLease === true,
    moduleRoots: [...message.moduleRoots],
    readableRoots: [...message.readableRoots],
  };
  untrustedContext = createContext('qwen-node-repl-untrusted');
  loader = createModuleLoader({
    untrustedContext,
    cwd: config.cwd,
    moduleRoots: config.moduleRoots,
    readableRoots: config.readableRoots,
  });
  send({ type: 'ready', generation, pid: process.pid });
}

function sortedBindingNames() {
  return [...bindings.keys()].sort();
}

function sortedBindingDescriptors() {
  return [...bindings]
    .map(([name, binding]) => ({ name, kind: binding.kind }))
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
}

function sameBindings(left, right) {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  return left.every(
    (binding, index) =>
      binding &&
      binding.name === right[index].name &&
      binding.kind === right[index].kind,
  );
}

function bindingKinds(bindingExports) {
  return new Map(
    bindingExports.map(({ bindingName, bindingKind }) => [
      bindingName,
      bindingKind,
    ]),
  );
}

function readPartialSnapshot(module, exportName, kinds) {
  try {
    const snapshot = module.namespace[exportName];
    if (!snapshot || typeof snapshot !== 'object') return null;
    const next = new Map();
    for (const name of Object.keys(snapshot)) {
      const kind = kinds.get(name);
      if (kind)
        next.set(name, {
          value: snapshot[name].value,
          reference: snapshot[name].binding,
          kind,
        });
    }
    return next;
  } catch {
    return null;
  }
}

function readSuccessfulBindings(module, bindingExports) {
  const next = new Map();
  for (const { bindingName, bindingKind, exportName } of bindingExports) {
    next.set(bindingName, {
      value: module.namespace[exportName].value,
      reference: module.namespace[exportName],
      kind: bindingKind,
    });
  }
  return next;
}

function restoreBindings(checkpoint) {
  for (const binding of checkpoint.values()) {
    if (binding.kind !== 'const') binding.reference.value = binding.value;
  }
  bindings = checkpoint;
}

async function flushCellEnd(exec, cancelled) {
  let cancelledFlush = Boolean(
    cancelled || exec.abortController.signal.aborted,
  );
  let admittedCancelledHook = false;
  let deadline = Date.now() + (cancelledFlush ? 200 : 1000);
  const scopes = [];
  const onAbort = () => {
    cancelledFlush = true;
    deadline = Math.min(deadline, Date.now() + 200);
  };
  exec.abortController.signal.addEventListener('abort', onAbort, {
    once: true,
  });
  try {
    for (const hook of [...cellEndHooks]) {
      const cancellationBudget = cancelledFlush;
      let budget = Math.min(200, deadline - Date.now());
      // A loaded event loop can spend the wall-clock grace before the loop
      // reaches this hook. The first hook admitted after cancellation starts
      // anyway, so which hooks flush does not depend on scheduling; its own
      // timer spends the budget and stops every hook after it.
      if (budget <= 0 && cancellationBudget && !admittedCancelledHook) {
        budget = 1;
      }
      if (budget <= 0) break;
      if (cancellationBudget) admittedCancelledHook = true;
      const scope = {
        execId: exec.execId,
        hookActive: true,
        cellSettled: false,
        cellEndHook: true,
        onClose: new Set(),
        onSettle: new Set(),
        timers: new Set(),
      };
      scopes.push(scope);
      let timer;
      try {
        // Also bound synchronous callbacks; a Promise race alone cannot do so.
        const hookResult = asyncContext.run(scope, () =>
          vm.runInNewContext('hook()', { hook }, { timeout: budget }),
        );
        if (
          hookResult !== null &&
          (typeof hookResult === 'object' ||
            typeof hookResult === 'function') &&
          typeof hookResult.then === 'function'
        ) {
          const timeout = new Promise((resolve) => {
            timer = hostSetTimeout(() => {
              // Timer expiry consumes the budget even if the wall clock lags.
              if (cancellationBudget) deadline = -Infinity;
              resolve();
            }, budget);
          });
          await Promise.race([hookResult, timeout]);
        }
      } catch {
        // A cleanup failure must not replace the cell's terminal result.
      } finally {
        scope.hookActive = false;
        hostClearTimeout(timer);
        for (const close of [...scope.onClose]) close();
        scope.onClose.clear();
        for (const cancel of [...scope.timers]) cancel();
        scope.timers.clear();
      }
    }
  } finally {
    exec.abortController.signal.removeEventListener('abort', onAbort);
  }
  // The budget bounds when hooks may start, not the work they dispatched; a
  // barrier registered late by that work is still awaited here.
  try {
    while (exec.hookBarriers.size > 0)
      await Promise.allSettled([...exec.hookBarriers]);
  } finally {
    for (const scope of scopes) {
      scope.cellSettled = true;
      for (const settle of [...scope.onSettle]) settle();
      scope.onSettle.clear();
    }
  }
}

async function handleExec(message) {
  if (!config || !loader) throw new Error('kernel is not initialized');
  if (activeExec) throw new Error('kernel received overlapping executions');
  if (pendingCancelExecId !== null && pendingCancelExecId !== message.execId) {
    pendingCancelExecId = null;
  }
  const expected = sortedBindingDescriptors();
  if (!sameBindings(message.previousBindings, expected)) {
    throw new Error('host and kernel binding snapshots are out of sync');
  }
  const nextBindingKinds = bindingKinds(message.bindingExports);
  const entryBindings = new Map(
    [...bindings].map(([name, binding]) => [
      name,
      { ...binding, value: binding.reference.value },
    ]),
  );

  const exec = {
    execId: message.execId,
    abortController: new globalThis.AbortController(),
    cancel: null,
    cancelRequested: false,
    cancellationBarriers: new Set(),
    hookBarriers: new Set(),
    rawTextBytes: 0,
    textEventCount: 0,
    rawTextTruncated: false,
    imageCount: 0,
    imageChars: 0,
    imagesDropped: 0,
    droppedTags: new Map(),
    previousDroppedTags: message.droppedTags ?? [],
    overflowAdvisoryFrames: 0,
    pendingAdvisory: null,
  };
  Object.defineProperty(exec.abortController.signal, 'waitUntil', {
    value: (value) => trackCancellationBarrier(exec, value),
  });
  Object.defineProperty(exec.abortController.signal, 'guardAwait', {
    value: (value) => guardCancellationContinuation(exec, value),
  });
  Object.defineProperty(exec.abortController.signal, 'guardAsyncIterable', {
    value: (value) => guardAsyncIterable(exec, value),
  });
  activeExec = exec;
  exec.managedIoLimits = message.io?.limits;
  activeManagedIo = message.io?.enabled
    ? createManagedIo({
        sendFrame: send,
        execId: message.execId,
        retryTimestamp: message.io.retryTimestamp,
        mintRequestId: (seed) =>
          `r1.${seed}.${randomBytes(16).toString('hex')}`,
        limits: message.io.limits,
        signal: exec.abortController.signal,
      })
    : null;
  setCurrentManagedIo(activeManagedIo);
  let cellModule = null;
  let hooksFlushed = false;
  try {
    await asyncContext.run({ execId: message.execId }, async () => {
      // Surface any rejection that settled between cells before running this one.
      while (lateRejections.length > 0) {
        emitText('console', 'error', lateRejections.shift());
      }
      const cell = loader.createCell(
        message.source,
        path.join(
          config.cwd,
          `.qwen_node_repl_cell_${generation}_${message.execId}.mjs`,
        ),
        bindings,
      );
      cellModule = cell.module;
      let rejectCancellation;
      const cancellation = new Promise((_, reject) => {
        rejectCancellation = reject;
      });
      activeExec.cancel = () => {
        if (
          activeExec?.execId !== message.execId ||
          activeExec.cancelRequested
        ) {
          return;
        }
        activeExec.cancelRequested = true;
        activeExec.abortController.abort();
        clearTimersForExec(message.execId);
        const barriers = [...activeExec.cancellationBarriers];
        if (barriers.length === 0) {
          rejectCancellation(new CellCancelledError());
          return;
        }
        void Promise.allSettled(barriers).then(() => {
          rejectCancellation(new CellCancelledError());
        });
      };
      if (pendingCancelExecId === message.execId) {
        pendingCancelExecId = null;
        activeExec.cancel();
      }
      let writeCuaGuide;
      const evaluation = (async () => {
        if (config.preloadCua && !untrustedContext.cua) {
          const { createCua } = await import('@qwen-code/cua-sdk/runtime');
          if (exec.cancelRequested || activeExec !== exec)
            throw new CellCancelledError();
          const runtime = untrustedContext.nodeRepl;
          // Only a participating broker gates Computer Use; the legacy server
          // keeps the upstream facade outside the desktop lease.
          Object.defineProperty(untrustedContext, 'cua', {
            value: config.desktopLease
              ? gateCua(createCua(runtime), desktopHost, gatedInvoke, {
                  barrier: trackDesktopCall,
                  observedAt: () => new Date().toISOString(),
                  ensureLease: ensureCellDesktopLease,
                })
              : createCua(runtime),
            enumerable: true,
          });
          writeCuaGuide = untrustedContext.cua.rewriteDocumentation.bind(
            untrustedContext.cua,
          );
        }
        if (exec.cancelRequested || activeExec !== exec)
          throw new CellCancelledError();
        await cell.evaluate({ timeout: message.timeoutMs });
      })();
      void evaluation.catch(() => undefined);
      try {
        await Promise.race([evaluation, cancellation]);
        if (activeExec.cancelRequested) throw new CellCancelledError();
      } finally {
        // Even a failed first cell keeps the guide after its own output.
        writeCuaGuide?.();
      }
      bindings = readSuccessfulBindings(cell.module, message.bindingExports);
    });
    hooksFlushed = true;
    await flushCellEnd(exec, false);
    if (exec.cancelRequested) throw new CellCancelledError();
    const usage = usageObservation();
    flushPendingAdvisory(exec);
    send({
      type: 'execResult',
      execId: message.execId,
      status: 'ok',
      bindingNames: sortedBindingNames(),
      rawTextTruncated: activeExec.rawTextTruncated,
      imagesDropped: activeExec.imagesDropped,
      droppedTags: [...exec.droppedTags.values()],
      ...(usage === null ? {} : { usage }),
    });
  } catch (error) {
    const described = describeThrown(error);
    const status =
      error instanceof CellCancelledError
        ? 'cancelled'
        : described.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
          ? 'timeout'
          : 'error';
    if (status === 'cancelled' || status === 'timeout') {
      exec.cancelRequested = true;
      if (!exec.abortController.signal.aborted) exec.abortController.abort();
      clearTimersForExec(message.execId);
      // Cancellable native APIs register their terminal promise through
      // signal.waitUntil. The JavaScript continuation stops immediately, but
      // the cell is not reported terminal until already-dispatched native work
      // has reached a known final state.
      await Promise.allSettled([...exec.cancellationBarriers]);
    }
    if (status === 'error' && cellModule) {
      const partial = readPartialSnapshot(
        cellModule,
        message.snapshotExportName,
        nextBindingKinds,
      );
      restoreBindings(partial ?? entryBindings);
    } else {
      restoreBindings(entryBindings);
    }
    if (!hooksFlushed) {
      await flushCellEnd(exec, status === 'cancelled' || status === 'timeout');
      if (status === 'cancelled' || status === 'timeout') {
        restoreBindings(entryBindings);
      }
    }
    const usage = usageObservation();
    flushPendingAdvisory(exec);
    send({
      type: 'execResult',
      execId: message.execId,
      status,
      bindingNames: sortedBindingNames(),
      rawTextTruncated: activeExec.rawTextTruncated,
      imagesDropped: activeExec.imagesDropped,
      droppedTags: [...exec.droppedTags.values()],
      errorName: described.name,
      errorMessage: described.message,
      ...(described.stack ? { errorStack: described.stack } : {}),
      ...(described.code ? { errorCode: described.code } : {}),
      ...(described.details ? { errorDetails: described.details } : {}),
      ...(usage === null ? {} : { usage }),
    });
  } finally {
    setCurrentManagedIo(null);
    activeManagedIo?.settle();
    activeManagedIo = null;
    desktopHost.setCellLease(null);
    activeExec = null;
  }
}

function handleCancel(message) {
  if (activeExec?.execId === message.execId) {
    activeExec.cancel?.();
    return;
  }
  pendingCancelExecId = message.execId;
}

function handleAddModuleRoot(message) {
  if (!config) throw new Error('kernel is not initialized');
  const root = {
    path: String(message.root.path),
    canonicalPath: String(message.root.canonicalPath),
  };
  if (
    !config.moduleRoots.some(
      (candidate) => candidate.canonicalPath === root.canonicalPath,
    )
  ) {
    config.moduleRoots.push(root);
  }
  send({
    type: 'addModuleRootResult',
    requestId: message.requestId,
    ok: true,
  });
}

async function shutdown(removeSessionTmpDir = false) {
  if (shuttingDown) return;
  shuttingDown = true;
  activeExec?.abortController.abort();
  clearAllTimers();
  const forceExit = hostSetTimeout(() => {
    try {
      signalKernelGroup('SIGKILL');
    } finally {
      process.exit(0);
    }
  }, 2000);
  forceExit.unref();
  try {
    desktopHost.dispose();
    for (const entry of processTreePending.values())
      entry.reject(new Error('the kernel is shutting down'));
    processTreePending.clear();
    await untrustedContext?.cua?.[Symbol.asyncDispose]?.();
  } catch (error) {
    process.stderr.write(
      `Computer Use cleanup failed: ${error?.message ?? String(error)}\n`,
    );
  }
  if (removeSessionTmpDir) {
    try {
      if (config?.tmpDir) {
        fs.rmSync(config.tmpDir, { recursive: true, force: true });
      }
    } catch {
      // The orphan is already exiting; cleanup remains best-effort.
    }
  }
  let finishing = false;
  const finish = async () => {
    if (finishing) return;
    finishing = true;
    try {
      await stopKernelGroup();
    } catch (error) {
      process.stderr.write(
        `Kernel process group cleanup failed: ${error.message}\n`,
      );
    }
    process.exit(0);
  };
  protocolInput.destroy();
  protocolOutput.end(finish);
  hostSetTimeout(finish, 100).unref();
}

function signalKernelGroup(signal) {
  if (process.platform === 'win32' || process.pid <= 1) return false;
  // The detached kernel is still alive, so its PID cannot have been reused by
  // a different group. Nothing signals this group from here after kernel exit.
  try {
    process.kill(-process.pid, signal);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function kernelGroupHasMembers() {
  return new Promise((resolve) => {
    const ps = execFile(
      '/bin/ps',
      ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='],
      {
        env: { LC_ALL: 'C' },
        timeout: 250,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        if (error) return resolve(undefined);
        let ownGroup = false;
        let members = false;
        for (const line of stdout.trim().split('\n')) {
          const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
          if (!match) return resolve(undefined);
          const [, pid, group, state] = match;
          if (Number(pid) === process.pid)
            ownGroup = Number(group) === process.pid;
          else if (
            Number(group) === process.pid &&
            Number(pid) !== ps.pid &&
            !state.startsWith('Z')
          )
            members = true;
        }
        resolve(ownGroup ? members : undefined);
      },
    );
  });
}

async function stopKernelGroup() {
  if (process.platform === 'win32' || process.pid <= 1) return;
  if ((await kernelGroupHasMembers()) === false) return;
  if (!signalKernelGroup('SIGTERM')) return;
  const deadline = performance.now() + 500;
  while (performance.now() < deadline) {
    await new Promise((resolve) => hostSetTimeout(resolve, 50));
    if ((await kernelGroupHasMembers()) === false) return;
  }
  signalKernelGroup('SIGKILL');
}

function fatal(error) {
  const described = describeThrown(error);
  send({ type: 'fatal', message: described.message });
  hostSetTimeout(() => process.exit(1), 10).unref();
}

function routeMessage(message) {
  if (!message || typeof message !== 'object') {
    throw new Error('protocol message must be an object');
  }
  if (message.type === 'shutdown') {
    shutdown();
    return;
  }
  if (message.type === 'cancel') {
    handleCancel(message);
    return;
  }
  if (message.type === 'ioResult') {
    activeManagedIo?.handleResult(message);
    return;
  }
  if (message.type === 'processTreeResult') {
    const entry = processTreePending.get(message.callId);
    if (entry === undefined) return;
    processTreePending.delete(message.callId);
    const result = message.result;
    if (result && typeof result === 'object' && result.ok === true) {
      entry.resolve(result.value);
      return;
    }
    const failure = result && typeof result === 'object' ? result.error : null;
    const error = new Error(
      failure && typeof failure.message === 'string'
        ? failure.message
        : 'The process snapshot failed.',
    );
    error.code =
      failure && typeof failure.code === 'string'
        ? failure.code
        : 'NATIVE_ERROR';
    if (failure && typeof failure.capability === 'string')
      error.capability = failure.capability;
    entry.reject(error);
    return;
  }
  if (message.type === 'desktopResult') {
    desktopHost.handleResult(message);
    return;
  }
  operationChain = operationChain
    .then(async () => {
      if (message.type === 'init') initialize(message);
      else if (message.type === 'exec') await handleExec(message);
      else if (message.type === 'addModuleRoot') handleAddModuleRoot(message);
      else
        throw new Error(`unknown host message type: ${String(message.type)}`);
    })
    .catch(fatal);
}

let inputBuffer = '';
let inputBufferBytes = 0;
// Index to start scanning for the next newline. Reset to 0 if a drain is ever
// interrupted, so complete frames left in the buffer are not skipped.
let inputScanFrom = 0;
protocolInput.setEncoding('utf8');
protocolInput.on('data', (chunk) => {
  const searchFrom = inputScanFrom;
  inputBuffer += chunk;
  inputBufferBytes += Buffer.byteLength(chunk, 'utf8');
  let drained = false;
  try {
    let newline = inputBuffer.indexOf('\n', searchFrom);
    while (newline !== -1) {
      const line = inputBuffer.slice(0, newline);
      inputBuffer = inputBuffer.slice(newline + 1);
      inputBufferBytes = Math.max(
        0,
        inputBufferBytes - Buffer.byteLength(line, 'utf8') - 1,
      );
      if (line.trim()) {
        try {
          routeMessage(JSON.parse(line));
        } catch (error) {
          fatal(error);
        }
      }
      newline = inputBuffer.indexOf('\n');
    }
    drained = true;
  } finally {
    inputScanFrom = drained ? inputBuffer.length : 0;
  }
  if (inputBufferBytes > 64 * 1024 * 1024) {
    fatal(new Error('host protocol frame exceeded 67108864 bytes'));
    inputBuffer = '';
    inputBufferBytes = 0;
    inputScanFrom = 0;
  }
});
protocolInput.on('end', () => shutdown(true));
protocolInput.on('error', () => shutdown(true));
protocolOutput.on('error', () => shutdown(true));

process.on('unhandledRejection', (error) => {
  const message = `Uncaught (in promise) ${describeThrown(error).message}`;
  // emitText is gated on the active exec, but rejections routinely settle just
  // AFTER the cell returns (a dangling promise, a timer callback). Reporting
  // them into the current exec when one is active, and otherwise buffering them
  // for the next cell, keeps them visible instead of vanishing silently.
  if (activeExec) {
    asyncContext.run({ execId: activeExec.execId }, () => {
      emitText('console', 'error', message);
    });
    return;
  }
  if (lateRejections.length < MAX_LATE_REJECTIONS) {
    lateRejections.push(message);
  }
});
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
