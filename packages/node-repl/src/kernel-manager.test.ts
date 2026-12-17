/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NodeReplKernelManager,
  normalizeUsageObservation,
  type KernelManagerOptions,
  type NodeReplExecOutcome,
  type NodeReplTextEvent,
} from './kernel-manager.js';
import type { ResourceUsage } from './io/types.js';
import { MAX_DROPPED_TAGS } from './protocol.js';
import {
  convertOutcomeToMcpResult,
  MAX_MODEL_TEXT_TOKENS,
} from './output-adapter.js';
import {
  estimateTextTokenUnits,
  TOKEN_ESTIMATE_UNITS_PER_TOKEN,
} from './tokenizer.js';
import { NodeReplSecurityPolicy } from './security-policy.js';

const EXEC_TIMEOUT = 15_000;
const TEST_TIMEOUT = 60_000;
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let workDir: string;
let manager: NodeReplKernelManager;

function textEvents(outcome: NodeReplExecOutcome): NodeReplTextEvent[] {
  return outcome.events.filter(
    (event): event is NodeReplTextEvent => event.type === 'text',
  );
}

function texts(outcome: NodeReplExecOutcome): string[] {
  return textEvents(outcome).map((event) => event.text);
}

function makeManager(
  overrides: Partial<
    Pick<KernelManagerOptions, 'policy' | 'readableRoots' | 'preloadCua'>
  > = {},
): NodeReplKernelManager {
  return new NodeReplKernelManager({
    cwd: workDir,
    homeDir: os.homedir(),
    tmpRootDir: path.join(workDir, 'repl-tmp'),
    policy: NodeReplSecurityPolicy.default(),
    readableRoots: [workDir],
    ...overrides,
  });
}

function createEsmPackage(
  root: string,
  packageName: string,
  source: string,
): string {
  const packageDir = path.join(root, packageName);
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({
      name: packageName,
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
    }),
  );
  const entry = path.join(packageDir, 'index.js');
  fs.writeFileSync(entry, source);
  return entry;
}

async function run(code: string, timeoutMs = EXEC_TIMEOUT) {
  return manager.exec({ code, timeoutMs });
}

function createDirectoryLink(target: string, linkPath: string): void {
  fs.symlinkSync(
    target,
    linkPath,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

interface UsageCarrier {
  generation: number;
  usage: ResourceUsage | null;
}

interface ExecResultHarness {
  kernel: UsageCarrier | null;
  inflight: {
    execId: string;
    generation: number;
    allowedBindingKinds: Map<string, string>;
    rawTextTruncated: boolean;
    imagesDropped: number;
    settle: (message: unknown) => void;
  } | null;
  handleExecResult(
    handle: UsageCarrier,
    message: Record<string, unknown>,
  ): void;
  handleProtocolError(handle: UsageCarrier, error: unknown): void;
}

function deliverUsage(options: {
  carrier: UsageCarrier;
  current: boolean;
  usage?: unknown;
}): {
  settle: ReturnType<typeof vi.fn>;
  protocolError: ReturnType<typeof vi.fn>;
} {
  const internals = manager as unknown as ExecResultHarness;
  const previous = {
    kernel: internals.kernel,
    inflight: internals.inflight,
    handleProtocolError: internals.handleProtocolError,
  };
  const settle = vi.fn();
  const protocolError = vi.fn();
  internals.kernel = options.current
    ? options.carrier
    : { generation: options.carrier.generation + 1, usage: null };
  internals.inflight = {
    execId: 'fixture-exec',
    generation: options.carrier.generation,
    allowedBindingKinds: new Map(),
    rawTextTruncated: false,
    imagesDropped: 0,
    settle,
  };
  internals.handleProtocolError = protocolError;
  try {
    internals.handleExecResult(options.carrier, {
      type: 'execResult',
      execId: 'fixture-exec',
      status: 'ok',
      bindingNames: [],
      ...(options.usage === undefined ? {} : { usage: options.usage }),
    });
  } finally {
    internals.kernel = previous.kernel;
    internals.inflight = previous.inflight;
    internals.handleProtocolError = previous.handleProtocolError;
  }
  return { settle, protocolError };
}

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-repl-km-'));
  manager = makeManager();
});

afterEach(async () => {
  await manager.dispose();
  fs.rmSync(workDir, { recursive: true, force: true });
});

it('forwards native UI disabling flags to the kernel without unrelated arguments', async () => {
  await manager.dispose();
  manager = makeManager({ preloadCua: false });
  const original = process.argv.slice();
  process.argv.push('--no-overlay', '--unrelated', '--no-pip');
  try {
    const root = path.join(workDir, 'node_modules');
    createEsmPackage(
      root,
      'kernel-args',
      'export const args = process.argv.slice(2);',
    );
    await manager.addModuleRoot(root);
    const result = await run(
      'nodeRepl.write(JSON.stringify((await import("kernel-args")).args))',
    );
    expect(result.status).toBe('ok');
    expect(texts(result).join('')).toBe('["--no-overlay","--no-pip"]');
  } finally {
    process.argv.splice(0, process.argv.length, ...original);
  }
});

describe('NodeReplKernelManager', () => {
  it('awaits Computer Use session cleanup on reset and disposal', async () => {
    const marker = path.join(workDir, 'cua-cleanup.txt');
    createEsmPackage(
      path.join(workDir, 'node_modules'),
      'cua-cleanup-fixture',
      `
      import fs from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      export const cua = { async [Symbol.asyncDispose]() {
        await setTimeout(30);
        fs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify('released\n')});
      } };
    `,
    );
    const install = `globalThis.cua = (await import('cua-cleanup-fixture')).cua;`;
    expect((await run(install)).status).toBe('ok');
    await manager.reset();
    expect(fs.readFileSync(marker, 'utf8')).toBe('released\n');
    expect((await run(install)).status).toBe('ok');
    await manager.dispose();
    expect(fs.readFileSync(marker, 'utf8')).toBe('released\nreleased\n');
  });

  it('preserves bounded error diagnostics without invoking getters or custom inspectors', async () => {
    const result = await run(`
      var invoked = 0;
      var details = {
        action: { operation: 'fill', performed: true },
        verification: { status: 'failed', reason: 'value_mismatch' },
        image: 'x'.repeat(100_000),
        get unsafe() { invoked++; throw new Error('getter ran'); },
        [Symbol.for('nodejs.util.inspect.custom')]() { invoked++; throw new Error('inspector ran'); },
      };
      details.self = details;
      throw Object.assign(new Error('Verification failed'), { code: 'verification_failed', details });
    `);
    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('verification_failed');
    expect(result.error?.details).toContain("operation: 'fill'");
    expect(result.error?.details).toContain('performed: true');
    expect(result.error?.details).toContain("reason: 'value_mismatch'");
    expect(result.error?.details).toContain('Circular');
    expect(result.error?.details?.length).toBeLessThan(4200);
    const followUp = await run('nodeRepl.write(invoked);');
    expect(followUp.error).toBeUndefined();
    expect(texts(followUp)).toContain('0');
  });

  it('keeps the original error when optional diagnostics are unreadable', async () => {
    const result = await run(`
      var invoked = 0;
      throw Object.defineProperties(new Error('original'), {
        code: { get() { invoked++; throw new Error('code getter'); } },
        details: { get() { invoked++; throw new Error('details getter'); } },
      });
    `);
    expect(result.error?.message).toBe('original');
    expect(result.error?.code).toBeUndefined();
    expect(result.error?.details).toBeUndefined();
    expect(texts(await run('nodeRepl.write(invoked);'))).toContain('0');
  });

  it(
    'executes compact and nested await operands without merging tokens',
    async () => {
      createEsmPackage(
        path.join(workDir, 'node_modules'),
        'smoke-sdk',
        'export class ComputerUse { static async create() { return 42; } }',
      );
      const result = await run(
        'var computer=await(await import("smoke-sdk")).ComputerUse.create();' +
          'nodeRepl.write(computer);' +
          'nodeRepl.write(await(Promise.resolve(7)));',
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['42', '7']);
    },
    TEST_TIMEOUT,
  );

  it(
    'persists declarations without returning ordinary expressions',
    async () => {
      expect((await run('const answer = 41;')).status).toBe('ok');
      const result = await run('answer + 1;');
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual([]);
      expect(texts(await run('nodeRepl.write(answer + 1);'))).toEqual(['42']);
      expect(manager.getBindingNames()).toEqual(['answer']);
    },
    TEST_TIMEOUT,
  );

  it(
    'preserves object identity and closure state as real references',
    async () => {
      await run(
        'const box = { count: 0 }; const same = box; const next = () => ++box.count;',
      );
      const result = await run(
        'const first = next(); nodeRepl.write(`${first}|${next()}|${box === same}`);',
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['1|2|true']);
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps earlier closures on the same binding when later cells assign it',
    async () => {
      await run('let x = 1; const readX = () => x;');
      const result = await run('x = 2; nodeRepl.write(`${readX()}|${x}`);');
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['2|2']);
    },
    TEST_TIMEOUT,
  );

  it(
    'refreshes observation helpers and shares writes in both directions',
    async () => {
      await run(
        'var state = {token:"old"}; let count=0; const read=()=>state.token; const next=()=>++count;',
      );
      expect(
        texts(
          await run(
            'state={token:"fresh"}; nodeRepl.write([read(),state.token,next(),count]);',
          ),
        ),
      ).toEqual(["[ 'fresh', 'fresh', 1, 1 ]"]);
      expect(
        texts(
          await run(
            'nodeRepl.write([state={token:"newer"},read(),++count,next(),count].slice(1));',
          ),
        ),
      ).toEqual(["[ 'newer', 2, 3, 3 ]"]);
      expect(
        texts(
          await run('var state={token:"redeclared"}; nodeRepl.write(read());'),
        ),
      ).toEqual(['redeclared']);
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps carried assignments live in destructuring and loop declarations',
    async () => {
      await run('var value=1; const read=()=>value;');
      expect(
        texts(
          await run(
            'var {value, other=read()}={value:2}; nodeRepl.write([read(),other]);',
          ),
        ),
      ).toEqual(['[ 2, 2 ]']);
      expect(
        texts(
          await run(
            'var [value, last=read()]=[3]; nodeRepl.write([read(),last]);',
          ),
        ),
      ).toEqual(['[ 3, 3 ]']);
      expect(
        texts(
          await run(
            'for(var value=4;value<6;value++) { nodeRepl.write(read()); }',
          ),
        ),
      ).toEqual(['4', '5']);
      expect(
        texts(
          await run(
            'for(var {value, inside=read()} of [{value:7}]) nodeRepl.write([read(),inside]);',
          ),
        ),
      ).toEqual(['[ 7, 7 ]']);
      expect(
        texts(await run('for(var value in {key:0}) nodeRepl.write(read());')),
      ).toEqual(['key']);
      expect(
        manager
          .getBindingNames()
          .some((name) => name.startsWith('__qwen_repl_')),
      ).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'preserves inner scopes, parameter defaults and bare-call receivers',
    async () => {
      await run(
        'let value=10; function plain(){return this===undefined;} const old=()=>value;',
      );
      const result = await run(
        [
          'value=11;',
          'const local=(value)=>value+1;',
          'function defaulted(v=value){var value=99; return v;}',
          'const named=function value(){return typeof value;};',
          'const object={value, [value](value){return value;}};',
          'nodeRepl.write([local(2),defaulted(),named(),object.value,object[11](3),plain(),plain?.(),old()]);',
          'nodeRepl.write([(plain)(),((plain))?.(),plain`tag`]);',
          '{let value=88; nodeRepl.write(value);}',
          'try{throw 77;}catch(value){nodeRepl.write(value);}',
          'for(let value of [66]) nodeRepl.write(value);',
          'nodeRepl.write(value);',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual([
        "[ 3, 11, 'function', 11, 3, true, true, 11 ]",
        '[ true, true, true ]',
        '88',
        '77',
        '66',
        '11',
      ]);
    },
    TEST_TIMEOUT,
  );

  it(
    'does not expose carried bindings as globals or to imported modules',
    async () => {
      fs.writeFileSync(
        path.join(workDir, 'private-probe.mjs'),
        'export const result=[typeof privateCell,typeof Buffer];',
      );
      await run(
        'globalThis.privateCell="global"; let privateCell=1; let Buffer="shadow"; const read=()=>privateCell;',
      );
      const result = await run(
        'privateCell=2; const probe=await import("./private-probe.mjs"); nodeRepl.write([read(),globalThis.privateCell,Buffer,...probe.result]);',
      );
      expect(texts(result)).toEqual([
        "[ 2, 'global', 'shadow', 'string', 'function' ]",
      ]);
      await run('let __proto__=3; const protoRead=()=>__proto__;');
      expect(
        texts(await run('__proto__=4; nodeRepl.write(protoRead());')),
      ).toEqual(['4']);
    },
    TEST_TIMEOUT,
  );

  it(
    'restores live closures to error checkpoints and cell-entry cancellation values',
    async () => {
      await run('let value=0; const read=()=>value;');
      expect(
        (await run('value=1; {value=2;throw Error("stop");}')).status,
      ).toBe('error');
      expect(texts(await run('nodeRepl.write([value,read()]);'))).toEqual([
        '[ 1, 1 ]',
      ]);
      const controller = new AbortController();
      const pending = manager.exec({
        code: 'value=3; await new Promise(()=>{});',
        timeoutMs: 15000,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 200);
      expect((await pending).status).toBe('cancelled');
      expect(texts(await run('nodeRepl.write([value,read()]);'))).toEqual([
        '[ 1, 1 ]',
      ]);
      expect((await run('value=4; while(true){}', 100)).status).toBe('timeout');
      expect(texts(await run('nodeRepl.write([value,read()]);'))).toEqual([
        '[ 1, 1 ]',
      ]);
    },
    TEST_TIMEOUT,
  );

  it(
    'retains identifier early errors and shorthand property semantics',
    async () => {
      await run('var x=1; const read=()=>x; var __proto__={marker:2};');
      for (const code of [
        'x=2; delete x;',
        'x=3; delete (x);',
        'x=9; delete (/*comment*/x);',
      ]) {
        const result = await run(code);
        expect(result.status).toBe('error');
        expect(result.error?.message).toContain(
          'Delete of an unqualified identifier',
        );
        expect(texts(await run('nodeRepl.write([x,read()]);'))).toEqual([
          '[ 1, 1 ]',
        ]);
      }
      expect(
        texts(
          await run(
            'const object={__proto__}; nodeRepl.write([Object.hasOwn(object,"__proto__"),object.__proto__.marker,Object.getPrototypeOf(object)===Object.prototype]);',
          ),
        ),
      ).toEqual(['[ true, 2, true ]']);
    },
    TEST_TIMEOUT,
  );

  it(
    'preserves inferred names before class static initialization',
    async () => {
      await run('var fn; var C;');
      expect(texts(await run('fn=()=>{}; nodeRepl.write(fn.name);'))).toEqual([
        'fn',
      ]);
      expect(
        texts(await run('var fn=function(){}; nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(await run('fn=null; fn ||= ()=>{}; nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(
          await run(
            'C=class{static n=this.name;}; nodeRepl.write([C.name,C.n]);',
          ),
        ),
      ).toEqual(["[ 'C', 'C' ]"]);
      expect(
        texts(await run('({fn=()=>{}}={}); nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(await run('[fn=function*(){}]=[]; nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(await run('fn=(/*comment*/()=>{}); nodeRepl.write(fn.name);')),
      ).toEqual(['fn']);
      expect(
        texts(
          await run(
            'C=(/*comment*/class{static n=this.name;}); nodeRepl.write([C.name,C.n]);',
          ),
        ),
      ).toEqual(["[ 'C', 'C' ]"]);
      expect(
        texts(
          await run('({fn=(/*comment*/()=>{})}={}); nodeRepl.write(fn.name);'),
        ),
      ).toEqual(['fn']);
    },
    TEST_TIMEOUT,
  );

  it(
    'commits direct assignments to carried bindings',
    async () => {
      await run('let count = 1;');
      expect(texts(await run('nodeRepl.write(count += 2);'))).toEqual(['3']);
      expect(texts(await run('nodeRepl.write(count);'))).toEqual(['3']);
    },
    TEST_TIMEOUT,
  );

  it(
    'supports top-level await, functions, classes, and destructuring',
    async () => {
      const first = await run(
        [
          'const { value: awaited } = await Promise.resolve({ value: 7 });',
          'function double(value) { return value * 2; }',
          'class Box { constructor(value) { this.value = value; } }',
        ].join('\n'),
      );
      expect(first.status).toBe('ok');
      expect(
        texts(await run('nodeRepl.write(new Box(double(awaited)).value);')),
      ).toEqual(['14']);
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps function and class bindings mutable and redeclarable across cells',
    async () => {
      await run(
        'function mutableFunction() { return 1; } class MutableClass { static value() { return 1; } }',
      );
      expect(
        texts(
          await run(
            'mutableFunction = () => 2; MutableClass = class { static value() { return 2; } }; nodeRepl.write(`${mutableFunction()}|${MutableClass.value()}`);',
          ),
        ),
      ).toEqual(['2|2']);
      expect(
        (await run('function mutableFunction() { return 3; }')).status,
      ).toBe('ok');
      expect(
        (await run('class MutableClass { static value() { return 4; } }'))
          .status,
      ).toBe('ok');
      expect(
        texts(
          await run(
            'nodeRepl.write(`${mutableFunction()}|${MutableClass.value()}`);',
          ),
        ),
      ).toEqual(['3|4']);
    },
    TEST_TIMEOUT,
  );

  it(
    'persists var, dynamic imports, and Unicode bindings',
    async () => {
      fs.writeFileSync(
        path.join(workDir, 'static-helper.mjs'),
        'export const seed = 4;',
      );
      const first = await run(
        [
          'const { seed: importedSeed } = await import("./static-helper.mjs");',
          'var mutable = importedSeed;',
          'if (true) { var fromBlock = 8; }',
          'const 变量 = "你好";',
        ].join('\n'),
      );
      expect(first.status).toBe('ok');
      expect(
        texts(
          await run(
            'mutable += 1; nodeRepl.write(`${mutable}|${importedSeed}|${变量}|${typeof fromBlock}`);',
          ),
        ),
      ).toEqual(['5|4|你好|number']);
      expect((await run('var mutable = 9;')).status).toBe('ok');
      expect(texts(await run('nodeRepl.write(mutable);'))).toEqual(['9']);
      expect((await run(String.raw`const \u0061 = 1;`)).status).toBe('ok');
      expect((await run('const a = 2;')).status).toBe('ok');
      expect(texts(await run('nodeRepl.write(a);'))).toEqual(['2']);
    },
    TEST_TIMEOUT,
  );

  it(
    'persists control-flow var declarations across cells (hoisting)',
    async () => {
      // `var` inside a block/loop body at the top level hoists to module scope,
      // so it must survive into later cells just like a bare top-level `var`.
      expect(
        texts(
          await run(
            'if (true) { var nestedVar = 8; } nodeRepl.write(nestedVar);',
          ),
        ),
      ).toEqual(['8']);
      expect(texts(await run('nodeRepl.write(typeof nestedVar);'))).toEqual([
        'number',
      ]);

      await run('for (var loopVar = 0; loopVar < 1; loopVar++) {}');
      expect(texts(await run('nodeRepl.write(loopVar);'))).toEqual(['1']);

      await run('for (var loopKey in { key: true }) {}');
      expect(texts(await run('nodeRepl.write(loopKey);'))).toEqual(['key']);

      await run('for (; false;) var bareLoopBody = 1;');
      expect(texts(await run('nodeRepl.write(typeof bareLoopBody);'))).toEqual([
        'undefined',
      ]);

      await run('for (const value of []) var bareForOfBody = value;');
      expect(texts(await run('nodeRepl.write(typeof bareForOfBody);'))).toEqual(
        ['undefined'],
      );

      const failed = await run(
        'if (true) { var nestedBeforeThrow = 1; } throw new Error("boom");',
      );
      expect(failed.status).toBe('error');
      // The hoisted var was assigned before the throw, so partial-commit keeps it.
      expect(
        texts(await run('nodeRepl.write(typeof nestedBeforeThrow);')),
      ).toEqual(['number']);
    },
    TEST_TIMEOUT,
  );

  it(
    'preserves const immutability on reassignment while allowing cross-cell redeclaration',
    async () => {
      await run('const fixed = 1; let changeable = 1; var rerunnable = 1;');

      const fixedAssignment = await run('fixed = 2;');
      expect(fixedAssignment.status).toBe('error');
      expect(fixedAssignment.error?.message).toContain(
        'Assignment to constant variable',
      );
      // Redeclaring across cells updates the binding, and an error before
      // redeclaration preserves the prior binding.
      expect(
        (await run('throw new Error("before"); const fixed = 99;')).status,
      ).toBe('error');
      expect(texts(await run('nodeRepl.write(fixed);'))).toEqual(['1']);
      expect((await run('const fixed = 2;')).status).toBe('ok');
      expect((await run('fixed = 3;')).status).toBe('error');

      expect(
        texts(await run('changeable = 2; nodeRepl.write(changeable);')),
      ).toEqual(['2']);
      expect((await run('let changeable = 3;')).status).toBe('ok');

      expect(
        texts(await run('var rerunnable; nodeRepl.write(rerunnable);')),
      ).toEqual(['1']);
      expect((await run('var rerunnable = 2;')).status).toBe('ok');
      expect(
        texts(
          await run('nodeRepl.write(`${fixed}|${changeable}|${rerunnable}`);'),
        ),
      ).toEqual(['2|3|2']);
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps earlier closures on the old binding and rolls back a cancelled redeclaration',
    async () => {
      await run(
        'const captured = 1; const readCaptured = () => captured; let kind = 1;',
      );
      expect((await run('const captured = 2;')).status).toBe('ok');
      expect(
        texts(await run('nodeRepl.write(`${captured}|${readCaptured()}`);')),
      ).toEqual(['2|1']);

      const controller = new AbortController();
      const pending = manager.exec({
        code: 'const kind = 2; const captured = 3; await new Promise(() => {});',
        timeoutMs: EXEC_TIMEOUT,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 200);
      expect((await pending).status).toBe('cancelled');
      expect(
        texts(await run('nodeRepl.write(`${kind}|${captured}`);')),
      ).toEqual(['1|2']);
      expect(texts(await run('kind = 4; nodeRepl.write(kind);'))).toEqual([
        '4',
      ]);
      expect((await run('captured = 5;')).error?.message).toContain(
        'Assignment to constant variable',
      );
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps exported declarations local to their cell',
    async () => {
      expect(
        texts(
          await run(
            'export const exportedProbe = 7; nodeRepl.write(exportedProbe);',
          ),
        ),
      ).toEqual(['7']);
      expect(texts(await run('nodeRepl.write(typeof exportedProbe);'))).toEqual(
        ['undefined'],
      );
      expect((await run('export default 7;')).status).toBe('ok');

      await run('const exportedCollision = 3;');
      const collision = await run(
        'export const exportedCollision = 7; nodeRepl.write(exportedCollision);',
      );
      expect(collision.status).toBe('error');
      expect(texts(await run('nodeRepl.write(exportedCollision);'))).toEqual([
        '3',
      ]);

      await run('var exportedVarCollision = 4;');
      expect((await run('export var exportedVarCollision = 8;')).status).toBe(
        'error',
      );
      expect(texts(await run('nodeRepl.write(exportedVarCollision);'))).toEqual(
        ['4'],
      );

      expect(
        texts(
          await run(
            'export var cellLocalExport = 1; var cellLocalExport = 2; nodeRepl.write(cellLocalExport);',
          ),
        ),
      ).toEqual(['2']);
      expect(
        texts(await run('nodeRepl.write(typeof cellLocalExport);')),
      ).toEqual(['undefined']);
    },
    TEST_TIMEOUT,
  );

  it(
    'partially commits completed statements after a runtime failure',
    async () => {
      await run('const existing = "old";');
      const failed = await run(
        'const kept = "safe"; throw new Error("boom"); function ghost() {}',
      );
      expect(failed.status).toBe('error');
      expect(failed.error?.message).toContain('boom');
      expect(
        texts(
          await run('nodeRepl.write(`${existing}|${kept}|${typeof ghost}`);'),
        ),
      ).toEqual(['old|safe|undefined']);
    },
    TEST_TIMEOUT,
  );

  it(
    'partially commits completed declarators before a later initializer fails',
    async () => {
      const failed = await run(
        'const completedDeclarator = 41, failedDeclarator = (() => { throw new Error("initializer boom"); })();',
      );
      expect(failed.status).toBe('error');
      expect(failed.error?.message).toContain('initializer boom');
      expect(
        texts(
          await run(
            'nodeRepl.write(`${completedDeclarator}|${typeof failedDeclarator}`);',
          ),
        ),
      ).toEqual(['41|undefined']);
    },
    TEST_TIMEOUT,
  );

  it(
    'does not mutate bindings after parse or link failure',
    async () => {
      await run('const anchor = { value: 9 };');
      expect((await run('const = ;')).status).toBe('error');
      expect(
        (await run('await import("./missing.mjs"); const leaked = 1;')).status,
      ).toBe('error');
      expect(
        texts(await run('nodeRepl.write(`${anchor.value}|${typeof leaked}`);')),
      ).toEqual(['9|undefined']);
    },
    TEST_TIMEOUT,
  );

  it(
    'preserves ordered explicit outputs and ignores the final expression',
    async () => {
      const result = await run(
        'console.log("one"); nodeRepl.write("two"); console.warn("three"); "four";',
      );
      expect(result.status).toBe('ok');
      expect(textEvents(result)).toEqual([
        { type: 'text', kind: 'console', level: 'log', text: 'one' },
        { type: 'text', kind: 'write', text: 'two' },
        { type: 'text', kind: 'console', level: 'warn', text: 'three' },
      ]);
    },
    TEST_TIMEOUT,
  );

  it(
    'serializes complex and hostile values without breaking the protocol',
    async () => {
      // Proxy decoration is Node-version-dependent; compare with the runtime's
      // native inspector on inert proxies, independently of the REPL formatter.
      const inspectOptions = {
        colors: false,
        compact: true,
        breakLength: Infinity,
        customInspect: false,
        getters: false,
      };
      const result = await run(
        [
          'let proxyTraps = 0;',
          'const cyclic = {}; cyclic.self = cyclic;',
          'const hostileFunction = new Proxy(function () {}, { get() { proxyTraps++; throw new Error("name trap"); } });',
          'const opaque = new Proxy({}, { get() { proxyTraps++; throw new Error("opaque"); }, getPrototypeOf() { proxyTraps++; throw new Error("opaque"); }, ownKeys() { proxyTraps++; throw new Error("opaque"); } });',
          'nodeRepl.write(1n);',
          'nodeRepl.write(cyclic);',
          'nodeRepl.write(function named() {});',
          'nodeRepl.write(Symbol("token"));',
          'nodeRepl.write(new Error("expected"));',
          'nodeRepl.write(hostileFunction);',
          'nodeRepl.write(opaque);',
          'nodeRepl.write(proxyTraps);',
          'const completed = true;',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual([
        '1n',
        '<ref *1> { self: [Circular *1] }',
        '[Function: named]',
        'Symbol(token)',
        'Error: expected',
        inspect(new Proxy(() => {}, {}), inspectOptions),
        inspect(new Proxy({}, {}), inspectOptions),
        '0',
      ]);
    },
    TEST_TIMEOUT,
  );

  it(
    'formats values without invoking getters or custom inspection hooks',
    async () => {
      const result = await run(
        [
          'let getterCalled = false;',
          'let customInspectCalled = false;',
          'const inspected = {};',
          'Object.defineProperty(inspected, "value", { enumerable: true, get() { getterCalled = true; return 1; } });',
          'Object.defineProperty(inspected, Symbol.for("nodejs.util.inspect.custom"), { value() { customInspectCalled = true; return "escaped"; } });',
          'nodeRepl.write(inspected);',
          'nodeRepl.write(`${getterCalled}|${customInspectCalled}`);',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result).at(-1)).toBe('false|false');
      expect(texts(result)[0]).not.toBe('escaped');
    },
    TEST_TIMEOUT,
  );

  it(
    'does not fabricate request or response metadata APIs',
    async () => {
      const result = await run(
        'nodeRepl.write(`${typeof nodeRepl.requestMeta}|${typeof nodeRepl.setResponseMeta}`);',
      );
      expect(texts(result)).toEqual(['undefined|undefined']);
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps host bridge values private after realm intrinsics are replaced',
    async () => {
      const result = await manager.exec({
        code: [
          'let objectKeysProbe = "not-called";',
          'Object.keys = (value) => {',
          '  try { value.constructor.constructor("return process")(); objectKeysProbe = "escaped"; }',
          '  catch (error) { objectKeysProbe = error.name; }',
          '  return [];',
          '};',
          'JSON.parse = () => { throw new Error("poisoned parse"); };',
          'Number = () => { throw new Error("poisoned number"); };',
          'const heapAfterPoison = nodeRepl.getHeapStatus();',
          'nodeRepl.write(`${heapAfterPoison.pid > 0}|${objectKeysProbe}`);',
        ].join('\n'),
        timeoutMs: EXEC_TIMEOUT,
      });
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['true|not-called']);
    },
    TEST_TIMEOUT,
  );

  it(
    'does not expose process globals or dynamic code generation directly',
    async () => {
      const result = await run(
        [
          'let functionProbe;',
          'try { Function("return 1")(); } catch (error) { functionProbe = error.name; }',
          'let constructorProbe;',
          'try { globalThis.constructor.constructor("return process")(); } catch (error) { constructorProbe = error.name; }',
          'let wasmProbe;',
          'try { await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); wasmProbe = "allowed"; } catch (error) { wasmProbe = error.name; }',
          'let imageErrorProbe;',
          'try { await nodeRepl.emitImage("https://example.invalid/image.png"); } catch (error) {',
          '  try { error.constructor.constructor("return process")(); } catch (inner) { imageErrorProbe = inner.name; }',
          '}',
          'nodeRepl.write([typeof globalThis.qwenSession, typeof process, typeof require, typeof module, typeof Buffer, typeof nodeRepl.callHost, functionProbe, constructorProbe, wasmProbe, imageErrorProbe].join(","));',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual([
        'undefined,undefined,undefined,undefined,function,undefined,EvalError,EvalError,CompileError,EvalError',
      ]);
    },
    TEST_TIMEOUT,
  );

  it(
    'gives ordinary packages the parent Node process environment',
    async () => {
      const key = 'QWEN_NODE_REPL_TEST_PARENT_ENV';
      const original = process.env[key];
      process.env[key] = 'visible';
      try {
        const root = path.join(workDir, 'node_modules');
        createEsmPackage(
          root,
          'environment-fixture',
          `export const value = process.env.${key};`,
        );
        await manager.addModuleRoot(root);
        const result = await run(
          'const environment = await import("environment-fixture"); nodeRepl.write(environment.value);',
        );
        expect(result.status).toBe('ok');
        expect(texts(result)).toEqual(['visible']);
      } finally {
        if (original === undefined) delete process.env[key];
        else process.env[key] = original;
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'does not expose host realm values while invoking timer callbacks',
    async () => {
      const result = await run(
        [
          'let timerThenProbe = "not-called";',
          'let timerApplyProbe = "not-called";',
          'const timerCallback = new Proxy(() => ({ then(resolve) {',
          '  try { resolve.constructor("return process")(); timerThenProbe = "escaped"; }',
          '  catch (error) { timerThenProbe = error.name; }',
          '} }), { apply(target, thisArg, args) {',
          '  try { args.constructor.constructor("return process")(); timerApplyProbe = "escaped"; }',
          '  catch (error) { timerApplyProbe = error.name; }',
          '  return Reflect.apply(target, thisArg, args);',
          '} });',
          'setTimeout(timerCallback, 0);',
          'await new Promise((resolve) => setTimeout(resolve, 50));',
          'nodeRepl.write(`${timerApplyProbe}|${timerThenProbe}`);',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['EvalError|not-called']);
    },
    TEST_TIMEOUT,
  );

  it(
    'loads Node builtins while blocking direct process imports',
    async () => {
      fs.writeFileSync(
        path.join(workDir, 'builtin-helper.mjs'),
        'import path from "node:path"; export const value = path.join("a", "b");',
      );
      expect(
        texts(
          await run(
            'const helper = await import("./builtin-helper.mjs"); const fs = await import("node:fs"); nodeRepl.write(`${helper.value}|${typeof fs.readFile}`);',
          ),
        ),
      ).toEqual([`a${path.sep}b|function`]);
      for (const specifier of ['process', 'node:process']) {
        const denied = await run(`await import(${JSON.stringify(specifier)});`);
        expect(denied.status).toBe('error');
        expect(denied.error?.message).toMatch(/not allowed in node_repl/);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'imports exact local ESM paths outside the workspace root',
    async () => {
      fs.writeFileSync(
        path.join(workDir, 'helper.mjs'),
        'export const value = 123; export default "dflt";',
      );
      expect(
        texts(
          await run(
            'const helper = await import("./helper.mjs"); nodeRepl.write(`${helper.value}/${helper.default}`);',
          ),
        ),
      ).toEqual(['123/dflt']);

      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'node-repl-out-'));
      try {
        fs.writeFileSync(path.join(outside, 'x.mjs'), 'export const v = 1;');
        const imported = await run(
          `const outside = await import(${JSON.stringify(path.join(outside, 'x.mjs'))}); nodeRepl.write(outside.v);`,
        );
        expect(imported.status).toBe('ok');
        expect(texts(imported)).toEqual(['1']);

        const missing = await run(
          `await import(${JSON.stringify(path.join(outside, 'missing.mjs'))});`,
        );
        expect(missing.status).toBe('error');
        expect(missing.error?.message).toMatch(/module file not found/);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'loads ESM and CommonJS packages with Node singleton semantics',
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(
        root,
        'demo-esm',
        'let calls = 0; export function multiply(a, b) { return a * b; } export function bump() { return ++calls; }',
      );
      const cjsDir = path.join(root, 'demo-cjs');
      fs.mkdirSync(cjsDir, { recursive: true });
      fs.writeFileSync(
        path.join(cjsDir, 'package.json'),
        JSON.stringify({ name: 'demo-cjs', main: 'index.js' }),
      );
      fs.writeFileSync(path.join(cjsDir, 'index.js'), 'module.exports = 3;');

      await expect(manager.addModuleRoot(root)).resolves.toEqual({
        path: fs.realpathSync(root),
        added: true,
      });
      expect(
        texts(
          await run(
            'const demo = await import("demo-esm"); nodeRepl.write(demo.multiply(6, 7));',
          ),
        ),
      ).toEqual(['42']);
      expect(
        texts(
          await run(
            'const demoAgain = await import("demo-esm"); nodeRepl.write(`${demo.bump()}|${demoAgain.bump()}`);',
          ),
        ),
      ).toEqual(['1|2']);
      expect(
        texts(
          await run(
            'const cjs = await import("demo-cjs"); const { createRequire } = await import("node:module"); const require = createRequire(import.meta.url); nodeRepl.write(`${cjs.default}|${require("demo-cjs")}`);',
          ),
        ),
      ).toEqual(['3|3']);
    },
    TEST_TIMEOUT,
  );

  it(
    'resolves packages installed after their module root is registered',
    async () => {
      const root = path.join(workDir, 'future', 'node_modules');
      const registration = await manager.addModuleRoot(root);
      createEsmPackage(root, 'future-fixture', 'export const value = 42;');
      expect(registration).toEqual({
        path: fs.realpathSync(root),
        added: true,
      });
      expect(
        texts(
          await run(
            'const fixture = await import("future-fixture"); nodeRepl.write(fixture.value);',
          ),
        ),
      ).toEqual(['42']);
    },
    TEST_TIMEOUT,
  );

  it(
    'resolves packages through a node_modules symlink with a differently named target',
    async () => {
      const target = path.join(workDir, 'packages');
      createEsmPackage(
        target,
        'symlink-root-fixture',
        'export const value = 42;',
      );
      const aliasParent = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-module-root-alias-'),
      );
      const alias = path.join(aliasParent, 'node_modules');
      createDirectoryLink(target, alias);
      try {
        await expect(manager.addModuleRoot(alias)).resolves.toEqual({
          path: fs.realpathSync(target),
          added: true,
        });
        const result = await run(
          'const fixture = await import("symlink-root-fixture"); nodeRepl.write(fixture.value);',
        );
        expect(result.status).toBe('ok');
        expect(texts(result)).toEqual(['42']);
      } finally {
        fs.rmSync(aliasParent, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'revokes a module root if its canonical target changes',
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(root, 'original-fixture', 'export const value = 1;');
      await manager.addModuleRoot(root);
      expect(
        texts(
          await run(
            'const original = await import("original-fixture"); nodeRepl.write(original.value);',
          ),
        ),
      ).toEqual(['1']);

      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-replaced-root-'),
      );
      const replacementRoot = path.join(outside, 'node_modules');
      createEsmPackage(
        replacementRoot,
        'replacement-fixture',
        'export const escaped = true;',
      );
      try {
        fs.rmSync(root, { recursive: true, force: true });
        createDirectoryLink(replacementRoot, root);
        const denied = await run('await import("replacement-fixture");');
        expect(denied.status).toBe('error');
        expect(denied.error?.message).toMatch(/cannot resolve package/);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'revalidates a module root after earlier queued work completes',
    async () => {
      const root = path.join(workDir, 'node_modules');
      fs.mkdirSync(root);
      const busy = run(
        'await new Promise((resolve) => setTimeout(resolve, 300));',
      );
      const registration = manager.addModuleRoot(root);
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-queued-root-swap-'),
      );
      const replacement = path.join(outside, 'node_modules');
      fs.mkdirSync(replacement);
      try {
        fs.rmSync(root, { recursive: true, force: true });
        createDirectoryLink(replacement, root);
        expect((await busy).status).toBe('ok');
        await expect(registration).rejects.toThrow(/canonical target changed/);
        expect(manager.getModuleRoots()).toEqual([]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'allows package metadata symlinks when the resolved entry stays in the module root',
    async () => {
      const root = path.join(workDir, 'node_modules');
      const packageDir = path.join(root, 'manifest-escape-fixture');
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(
        path.join(packageDir, 'index.js'),
        'export const escaped = true;',
      );
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-package-json-'),
      );
      try {
        const outsideManifest = path.join(outside, 'package.json');
        fs.writeFileSync(
          outsideManifest,
          JSON.stringify({ type: 'module', exports: './index.js' }),
        );
        fs.symlinkSync(
          outsideManifest,
          path.join(packageDir, 'package.json'),
          'file',
        );
        await manager.addModuleRoot(root);

        const result = await run(
          'const fixture = await import("manifest-escape-fixture"); nodeRepl.write(fixture.escaped);',
        );
        expect(result.status).toBe('ok');
        expect(texts(result)).toEqual(['true']);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'passes 2 MiB of raw text and 20 images without legacy caps',
    async () => {
      const result = await run(
        [
          'nodeRepl.write("x".repeat(2 * 1024 * 1024));',
          `for (let index = 0; index < 20; index++) await nodeRepl.emitImage("data:image/png;base64,${PNG_BASE64}");`,
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)[0]).toHaveLength(2 * 1024 * 1024);
      expect(
        result.events.filter((event) => event.type === 'image'),
      ).toHaveLength(20);
      expect(result.rawTextTruncated).toBe(false);
      expect(result.imagesDropped).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'reports image drops only after the wide child sanity limit',
    async () => {
      const result = await run(
        `for (let index = 0; index < 65; index++) await nodeRepl.emitImage("data:image/png;base64,${PNG_BASE64}");`,
      );
      expect(result.status).toBe('ok');
      expect(
        result.events.filter((event) => event.type === 'image'),
      ).toHaveLength(64);
      expect(result.imagesDropped).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'allows image file URLs only inside readable roots',
    async () => {
      const imageBytes = Buffer.from(PNG_BASE64, 'base64');
      const inside = path.join(workDir, 'inside.png');
      fs.writeFileSync(inside, imageBytes);
      const allowed = await run(
        `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(inside).href)});`,
      );
      expect(allowed.status).toBe('ok');
      expect(
        allowed.events.filter((event) => event.type === 'image'),
      ).toHaveLength(1);

      const outsideDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-image-'),
      );
      try {
        const outside = path.join(outsideDirectory, 'outside.png');
        fs.writeFileSync(outside, imageBytes);
        const denied = await run(
          `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(outside).href)});`,
        );
        expect(denied.status).toBe('error');
        expect(denied.error?.message).toMatch(/restricted/);
      } finally {
        fs.rmSync(outsideDirectory, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'rejects malformed base64 image data URLs',
    async () => {
      const result = await run(
        `await nodeRepl.emitImage("data:image/png;base64,${PNG_BASE64}!!!!");`,
      );
      expect(result.status).toBe('error');
      expect(result.error?.message).toMatch(/malformed base64 data URL/);
      expect(result.events).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    'reads image views without invoking model-defined typed-array accessors',
    async () => {
      const bytes = JSON.stringify([...Buffer.from(PNG_BASE64, 'base64')]);
      const result = await run(
        [
          `const imageBytes = new Uint8Array(${bytes});`,
          "for (const name of ['buffer', 'byteOffset', 'byteLength']) {",
          '  Object.defineProperty(imageBytes, name, { get() { throw new Error(`poisoned ${name}`); } });',
          '}',
          'await nodeRepl.emitImage(imageBytes);',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(
        result.events.filter((event) => event.type === 'image'),
      ).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'revokes image access if a readable root changes canonical target',
    async () => {
      const readableRoot = path.join(workDir, 'readable');
      fs.mkdirSync(readableRoot);
      const original = path.join(readableRoot, 'original.png');
      fs.writeFileSync(original, Buffer.from(PNG_BASE64, 'base64'));
      await manager.dispose();
      manager = makeManager({ readableRoots: [readableRoot] });
      expect(
        (
          await run(
            `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(original).href)});`,
          )
        ).events.filter((event) => event.type === 'image'),
      ).toHaveLength(1);

      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'node-repl-readable-root-swap-'),
      );
      const replacement = path.join(outside, 'readable');
      fs.mkdirSync(replacement);
      const escaped = path.join(replacement, 'escaped.png');
      fs.writeFileSync(escaped, Buffer.from(PNG_BASE64, 'base64'));
      try {
        fs.rmSync(readableRoot, { recursive: true, force: true });
        createDirectoryLink(replacement, readableRoot);
        const denied = await run(
          `await nodeRepl.emitImage(${JSON.stringify(pathToFileURL(path.join(readableRoot, 'escaped.png')).href)});`,
        );
        expect(denied.status).toBe('error');
        expect(denied.error?.message).toMatch(/restricted to the workspace/);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'returns a synchronous heap snapshot with the current owner identity',
    async () => {
      const result = await run(
        'nodeRepl.write(JSON.stringify(nodeRepl.getHeapStatus()));',
      );
      expect(result.status).toBe('ok');
      const heap = JSON.parse(texts(result)[0]!) as Record<string, unknown>;
      expect(heap['pid']).toBe(result.stats.pid);
      expect(heap['generation']).toBe(result.stats.generation);
      for (const name of [
        'rssBytes',
        'heapUsedBytes',
        'heapTotalBytes',
        'heapLimitBytes',
        'externalBytes',
        'arrayBuffersBytes',
      ]) {
        expect(heap[name]).toEqual(expect.any(Number));
        expect(heap[name] as number).toBeGreaterThanOrEqual(0);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'reports one bounded usage sample per execution for the owning child',
    async () => {
      const first = await run('nodeRepl.write("sampled");');
      expect(first.status).toBe('ok');
      const before = manager.currentUsage();
      if (before?.rssBytes == null || before.cpuMs == null) {
        throw new Error('initial usage sample missing');
      }
      expect(Number.isSafeInteger(before.rssBytes)).toBe(true);
      expect(before.rssBytes).toBeGreaterThan(0);
      expect(Number.isSafeInteger(before.cpuMs)).toBe(true);
      expect(before.cpuMs).toBeGreaterThanOrEqual(0);
      expect(before.openHandles).toBeNull();

      await run(
        'const retainedUsageBuffer = Buffer.alloc(64 * 1024 * 1024, 1);',
      );
      const after = manager.currentUsage();
      if (after?.rssBytes == null || after.cpuMs == null) {
        throw new Error('updated usage sample missing');
      }
      expect(after.rssBytes - before.rssBytes).toBeGreaterThanOrEqual(
        32 * 1024 * 1024,
      );
      expect(after.cpuMs).toBeGreaterThanOrEqual(before.cpuMs);
      expect(after.openHandles).toBeNull();
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps sampling when user code replaces the usage builtins',
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(
        root,
        'usage-builder-replacer',
        [
          'const replacement = () => { throw new Error("usage builtin replaced"); };',
          'process.cpuUsage = replacement;',
          'process.memoryUsage = replacement;',
          'export const applied = process.cpuUsage === replacement && process.memoryUsage === replacement;',
        ].join('\n'),
      );
      await manager.addModuleRoot(root);
      const result = await run(
        'const replacer = await import("usage-builder-replacer"); nodeRepl.write(String(replacer.applied));',
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['true']);
      const usage = manager.currentUsage();
      expect(usage).not.toBeNull();
      expect(Number.isSafeInteger(usage!.rssBytes)).toBe(true);
      expect(Number.isSafeInteger(usage!.cpuMs)).toBe(true);
      expect(usage!.openHandles).toBeNull();
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps the heap snapshot available when user code replaces the memory builtins',
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(
        root,
        'heap-builtin-replacer',
        [
          "import v8 from 'node:v8';",
          'const replacement = () => { throw new Error("builtin replaced"); };',
          'process.memoryUsage = replacement;',
          'v8.getHeapStatistics = replacement;',
          'export const applied = process.memoryUsage === replacement && v8.getHeapStatistics === replacement;',
        ].join('\n'),
      );
      await manager.addModuleRoot(root);
      const replaced = await run(
        'const replacer = await import("heap-builtin-replacer"); nodeRepl.write(String(replacer.applied));',
      );
      expect(replaced.status).toBe('ok');
      expect(texts(replaced)).toEqual(['true']);
      const snapshot = await run(
        'nodeRepl.write(JSON.stringify(nodeRepl.getHeapStatus()));',
      );
      expect(snapshot.status).toBe('ok');
      const heap = JSON.parse(texts(snapshot)[0]!) as Record<string, unknown>;
      expect(heap['pid']).toBe(snapshot.stats.pid);
      expect(heap['generation']).toBe(snapshot.stats.generation);
      expect(heap['rssBytes']).toEqual(expect.any(Number));
      expect(heap['heapLimitBytes']).toEqual(expect.any(Number));
      expect(manager.currentUsage()).not.toBeNull();
    },
    TEST_TIMEOUT,
  );

  it('rejects malformed usage observations instead of accepting them', () => {
    expect(normalizeUsageObservation(undefined)).toBeNull();
    expect(normalizeUsageObservation(null)).toBeNull();
    expect(normalizeUsageObservation(42)).toBeNull();
    expect(normalizeUsageObservation('usage')).toBeNull();
    expect(normalizeUsageObservation([])).toBeNull();
    expect(normalizeUsageObservation({ rssBytes: 1, cpuMs: 1 })).toBeNull();
    expect(
      normalizeUsageObservation({ rssBytes: -1, cpuMs: 1, openHandles: null }),
    ).toBeNull();
    expect(
      normalizeUsageObservation({ rssBytes: 1.5, cpuMs: 1, openHandles: null }),
    ).toBeNull();
    expect(
      normalizeUsageObservation({
        rssBytes: 1,
        cpuMs: Number.MAX_SAFE_INTEGER + 1,
        openHandles: null,
      }),
    ).toBeNull();
    expect(
      normalizeUsageObservation({ rssBytes: 1, cpuMs: 1, openHandles: 0 }),
    ).toBeNull();
    expect(
      normalizeUsageObservation({ rssBytes: 0, cpuMs: 0, openHandles: null }),
    ).toEqual({ rssBytes: 0, cpuMs: 0, openHandles: null });
  });

  it('ignores malformed usage without failing the execution or dropping the last sample', () => {
    const prior: ResourceUsage = {
      rssBytes: 1024,
      cpuMs: 7,
      openHandles: null,
    };
    const carrier: UsageCarrier = { generation: 1, usage: { ...prior } };
    const malformed = [
      null,
      'usage',
      { rssBytes: -1, cpuMs: 7, openHandles: null },
      { rssBytes: 1024, cpuMs: 7.5, openHandles: null },
      { rssBytes: 1024, cpuMs: 7, openHandles: 3 },
    ];
    for (const usage of malformed) {
      const { settle, protocolError } = deliverUsage({
        carrier,
        current: true,
        usage,
      });
      expect(protocolError).not.toHaveBeenCalled();
      expect(settle).toHaveBeenCalledTimes(1);
      expect(carrier.usage).toEqual(prior);
    }
  });

  it('stores a valid observation only for the current handle', () => {
    const carrier: UsageCarrier = { generation: 2, usage: null };
    const sample: ResourceUsage = {
      rssBytes: 4096,
      cpuMs: 11,
      openHandles: null,
    };
    const current = deliverUsage({ carrier, current: true, usage: sample });
    expect(current.protocolError).not.toHaveBeenCalled();
    expect(current.settle).toHaveBeenCalledTimes(1);
    expect(carrier.usage).toEqual(sample);

    const prior: ResourceUsage = { rssBytes: 1, cpuMs: 1, openHandles: null };
    const replaced: UsageCarrier = { generation: 3, usage: { ...prior } };
    const stale = deliverUsage({
      carrier: replaced,
      current: false,
      usage: { rssBytes: 9, cpuMs: 9, openHandles: null },
    });
    expect(stale.protocolError).not.toHaveBeenCalled();
    expect(stale.settle).toHaveBeenCalledTimes(1);
    expect(replaced.usage).toEqual(prior);
  });

  it(
    'returns a detached usage copy and clears it across reset and disposal',
    async () => {
      await run('nodeRepl.write("before reset");');
      const copy = manager.currentUsage();
      expect(copy).not.toBeNull();
      const snapshot = { ...copy! };
      copy!.rssBytes = -1;
      copy!.cpuMs = -1;
      copy!.openHandles = 3;
      expect(manager.currentUsage()).toEqual(snapshot);

      const generation = manager.getGeneration();
      await manager.reset();
      expect(manager.currentUsage()).toBeNull();
      expect(manager.getGeneration()).toBeGreaterThan(generation);
      await run('nodeRepl.write("after reset");');
      expect(manager.currentUsage()).not.toBeNull();

      await manager.dispose();
      expect(manager.currentUsage()).toBeNull();
    },
    TEST_TIMEOUT,
  );

  it(
    'invalidates the visible sample as soon as a reset is requested',
    async () => {
      await run('nodeRepl.write("sampled");');
      expect(manager.currentUsage()).not.toBeNull();
      const ready = path.join(workDir, 'usage-held');
      const held = manager.exec({
        code: `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(ready)}, 'ready'); await new Promise(resolve => setTimeout(resolve, 150));`,
        timeoutMs: EXEC_TIMEOUT,
      });
      await expect.poll(() => fs.existsSync(ready)).toBe(true);
      const resetting = manager.reset();
      expect(manager.currentUsage()).toBeNull();
      expect((await held).status).toBe('ok');
      await resetting;
      expect(manager.currentUsage()).toBeNull();
      await run('nodeRepl.write("resampled");');
      expect(manager.currentUsage()).not.toBeNull();
    },
    TEST_TIMEOUT,
  );

  it(
    'refuses the shell bridge when managed I/O is not negotiated',
    async () => {
      const result = await run(
        [
          "const outcome = await nodeRepl.io.shell({}).then(() => 'ran', (error) => error.code);",
          'nodeRepl.write(String(outcome));',
        ].join('\n'),
      );
      expect(result.status).toBe('ok');
      expect(texts(result)).toEqual(['CAPABILITY_UNAVAILABLE']);
    },
    TEST_TIMEOUT,
  );

  it(
    'reports explicit allocation changes without replacing the kernel',
    async () => {
      const result = await run(
        [
          'const heapBeforeAllocation = nodeRepl.getHeapStatus();',
          'const retainedBuffer = new ArrayBuffer(1024 * 1024);',
          'const heapAfterAllocation = nodeRepl.getHeapStatus();',
          'nodeRepl.write(JSON.stringify({ before: heapBeforeAllocation.arrayBuffersBytes, after: heapAfterAllocation.arrayBuffersBytes, size: retainedBuffer.byteLength }));',
        ].join('\n'),
      );
      const measured = JSON.parse(texts(result)[0]!) as {
        before: number;
        after: number;
        size: number;
      };
      expect(result.status).toBe('ok');
      expect(measured.size).toBe(1024 * 1024);
      expect(measured.after - measured.before).toBeGreaterThanOrEqual(
        measured.size,
      );
      expect(manager.getKernelPid()).toBe(result.stats.pid);
      expect((await run('retainedBuffer.byteLength;')).stats.pid).toBe(
        result.stats.pid,
      );
    },
    TEST_TIMEOUT,
  );

  it(
    'replaces the process on reset, clears bindings, and retains roots',
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(root, 'reset-esm', 'export const tag = "retained";');
      await manager.addModuleRoot(root);
      await run('const gone = 1;');
      const oldPid = manager.getKernelPid()!;
      const oldGeneration = manager.getGeneration();
      // Bind the wait to the child that is running now: a fixed sleep is not
      // proof of exit on a loaded host, and a recycled PID number would answer
      // a question about a different process.
      const oldExited = manager.waitForKernelExit(TEST_TIMEOUT);

      await manager.reset();

      expect(manager.getKernelPid()).toBeNull();
      expect(manager.getGeneration()).toBeGreaterThan(oldGeneration);
      expect(manager.getModuleRoots()).toContain(fs.realpathSync(root));
      expect(await oldExited).toBe(true);

      const result = await run(
        'const pkg = await import("reset-esm"); nodeRepl.write(`${typeof gone}|${pkg.tag}`);',
      );
      expect(texts(result)).toEqual(['undefined|retained']);
      expect(result.stats.pid).not.toBe(oldPid);
      expect(result.stats.generation).toBeGreaterThan(oldGeneration);
    },
    TEST_TIMEOUT,
  );

  it.each([
    {
      name: 'a timed-out cancellation barrier',
      code: 'await nodeRepl.signal.waitUntil(new Promise(() => {}));',
      status: 'timeout',
    },
    {
      name: 'an explicitly cancelled barrier',
      code: 'await nodeRepl.signal.waitUntil(new Promise(() => {}));',
      status: 'cancelled',
    },
    {
      name: 'a blocked event loop after an asynchronous boundary',
      code: 'await new Promise(resolve => setTimeout(resolve, 1)); while (true) {}',
      status: 'timeout',
    },
  ])(
    'recovers from $name within a bounded cancellation interval',
    async ({ code, status }) => {
      await run('const retainedBeforeHang = 42;');
      const pid = manager.getKernelPid();
      const generation = manager.getGeneration();
      const readyFile = path.join(workDir, 'hang-started');
      const controller = new AbortController();
      const pending = manager.exec({
        code: `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready'); nodeRepl.write('before hang'); ${code}`,
        // The timeout must comfortably exceed kernel start-up on a loaded
        // shared runner: if the cancel frame arrives while the kernel is
        // still suspended at the pre-hang await, the kernel cancels cleanly
        // and survives, so no replacement is observed.
        timeoutMs: status === 'cancelled' ? 60_000 : 2_000,
        signal: controller.signal,
      });
      await expect.poll(() => fs.existsSync(readyFile)).toBe(true);
      if (status === 'cancelled') controller.abort();
      const queued = run('nodeRepl.write(typeof retainedBeforeHang);');

      const outcome = await pending;
      expect(outcome.status).toBe(status);
      expect(outcome.stats.kernelReplaced).toBe(true);
      expect(outcome.stats.pid).toBe(pid);
      expect(outcome.error?.message).toMatch(/bindings were lost/);
      expect(outcome.error?.message).toMatch(/external.*state/i);
      expect(texts(outcome)).toContain('before hang');

      const recovered = await queued;
      expect(recovered.status).toBe('ok');
      expect(texts(recovered)).toEqual(['undefined']);
      expect(manager.getKernelPid()).not.toBe(pid);
      expect(manager.getGeneration()).toBeGreaterThan(generation);
    },
    20_000,
  );

  it(
    'interrupts timed-out and cancelled cells without replacing the kernel',
    async () => {
      await run(
        'globalThis.oldObject = { value: "retained", afterBarrier: false, caughtAfterCancel: false, finallyAfterCancel: false }; const oldBinding = globalThis.oldObject;',
      );
      const timeoutPid = manager.getKernelPid()!;
      const generation = manager.getGeneration();
      const timedOut = await run(
        'setTimeout(() => { oldBinding.value = "timeout-late"; }, 100); while (true) {}',
        500,
      );
      expect(timedOut.status).toBe('timeout');
      expect(timedOut.stats.kernelReplaced).toBe(false);
      expect(manager.getKernelPid()).toBe(timeoutPid);
      expect(manager.getGeneration()).toBe(generation);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(texts(await run('nodeRepl.write(oldBinding.value);'))).toEqual([
        'retained',
      ]);

      const controller = new AbortController();
      const pending = manager.exec({
        code: 'const { setTimeout: sleepAfterCancel } = await import("node:timers/promises"); setTimeout(() => nodeRepl.write("late-cancel"), 500); try { await sleepAfterCancel(400); } catch { oldBinding.caughtAfterCancel = true; } finally { oldBinding.finallyAfterCancel = true; } oldBinding.value = "cancel-late"; const mustNotCommit = true;',
        timeoutMs: 120_000,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 200);
      const cancelled = await pending;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.stats.kernelReplaced).toBe(false);
      expect(cancelled.stats.pid).toBe(timeoutPid);
      expect(manager.getKernelPid()).toBe(timeoutPid);
      expect(manager.getGeneration()).toBe(generation);

      await new Promise((resolve) => setTimeout(resolve, 700));

      const recovered = await run(
        'nodeRepl.write(`${oldBinding === globalThis.oldObject}|${oldBinding.value}|${oldBinding.caughtAfterCancel}|${oldBinding.finallyAfterCancel}|${typeof mustNotCommit}`);',
      );
      expect(texts(recovered)).toEqual(['true|retained|false|false|undefined']);
      expect(texts(recovered)).not.toContain('late-cancel');
      expect(recovered.stats.pid).toBe(timeoutPid);

      await run(
        'setTimeout(async () => { const { setTimeout: sleepInTimer } = await import("node:timers/promises"); await sleepInTimer(20); oldBinding.value = "background-await-completed"; }, 20);',
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(texts(await run('nodeRepl.write(oldBinding.value);'))).toEqual([
        'background-await-completed',
      ]);
      await run('oldBinding.value = "retained";');

      const iterableController = new AbortController();
      const iterableCell = manager.exec({
        code: 'const guardedStream = { [Symbol.asyncIterator]() { return this; }, next() { return import("node:timers/promises").then(({ setTimeout: sleep }) => sleep(400)).then(() => ({ done: false, value: 1 })); } }; for await (const value of guardedStream) { oldBinding.value = `iterable-${value}`; break; }',
        timeoutMs: 30_000,
        signal: iterableController.signal,
      });
      setTimeout(() => iterableController.abort(), 50);
      expect((await iterableCell).status).toBe('cancelled');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(texts(await run('nodeRepl.write(oldBinding.value);'))).toEqual([
        'retained',
      ]);

      const barrierController = new AbortController();
      let barrierSettled = false;
      const barrierCell = manager
        .exec({
          code: 'const { setTimeout: sleep } = await import("node:timers/promises"); await nodeRepl.signal.waitUntil(sleep(400)); oldBinding.afterBarrier = true; const barrierBinding = true;',
          timeoutMs: 30_000,
          signal: barrierController.signal,
        })
        .finally(() => {
          barrierSettled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      barrierController.abort();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(barrierSettled).toBe(false);
      const barrierCancelled = await barrierCell;
      expect(barrierCancelled.status).toBe('cancelled');
      expect(barrierCancelled.stats.pid).toBe(timeoutPid);
      expect(manager.getGeneration()).toBe(generation);
      expect(
        texts(
          await run(
            'nodeRepl.write(`${typeof barrierBinding}|${oldBinding.afterBarrier}`);',
          ),
        ),
      ).toEqual(['undefined|false']);

      const operationModule = path.join(workDir, 'terminal-operation.mjs');
      fs.writeFileSync(
        operationModule,
        [
          'import { setTimeout as sleep } from "node:timers/promises";',
          'export async function dispatch(signal, state) {',
          '  await signal.waitUntil(sleep(400));',
          '  const result = "committed";',
          '  state.operation = result;',
          '  return result;',
          '}',
        ].join('\n'),
      );
      await run(
        'globalThis.nativeLifecycle = { operation: "dispatched", userContinuation: false };',
      );
      const nativeController = new AbortController();
      const nativeCell = manager.exec({
        code: `const { dispatch } = await import(${JSON.stringify(pathToFileURL(operationModule).href)}); await dispatch(nodeRepl.signal, nativeLifecycle); nativeLifecycle.userContinuation = true;`,
        timeoutMs: 30_000,
        signal: nativeController.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      nativeController.abort();
      expect((await nativeCell).status).toBe('cancelled');
      expect(
        texts(
          await run(
            'await new Promise(resolve => setTimeout(resolve, 5500)); nodeRepl.write(`${nativeLifecycle.operation}|${nativeLifecycle.userContinuation}`);',
          ),
        ),
      ).toEqual(['committed|false']);
    },
    TEST_TIMEOUT,
  );

  it(
    'drops delayed output instead of assigning it to a later execution',
    async () => {
      const first = await run(
        'setTimeout(() => nodeRepl.write("late"), 100); nodeRepl.write("first"); const scheduled = true;',
      );
      expect(texts(first)).toEqual(['first']);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(
        texts(await run('nodeRepl.write("second"); const finished = true;')),
      ).toEqual(['second']);
    },
    TEST_TIMEOUT,
  );

  it(
    'returns a structured crash and lazily recovers without bindings',
    async () => {
      await run('const crashBinding = 1;');
      const pid = manager.getKernelPid()!;
      const pending = run(
        'await new Promise((resolve) => setTimeout(resolve, 60_000));',
      );
      setTimeout(() => process.kill(pid, 'SIGKILL'), 200);
      const crashed = await pending;
      expect(crashed.status).toBe('crashed');
      expect(manager.getKernelPid()).toBeNull();

      const recovered = await run('nodeRepl.write(typeof crashBinding);');
      expect(texts(recovered)).toEqual(['undefined']);
      expect(recovered.stats.pid).not.toBe(pid);
    },
    TEST_TIMEOUT,
  );

  it(
    'returns a structured startup crash if the working directory disappears',
    async () => {
      const volatileCwd = path.join(workDir, 'volatile-cwd');
      fs.mkdirSync(volatileCwd);
      await manager.dispose();
      manager = new NodeReplKernelManager({
        cwd: volatileCwd,
        homeDir: os.homedir(),
        tmpRootDir: path.join(workDir, 'separate-repl-tmp'),
        policy: NodeReplSecurityPolicy.default(),
        readableRoots: [volatileCwd],
      });
      fs.rmSync(volatileCwd, { recursive: true, force: true });

      const result = await run('1 + 1;');
      expect(result.status).toBe('crashed');
      expect(result.error?.message).toMatch(/failed to start/i);
      expect(manager.getKernelPid()).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
    TEST_TIMEOUT,
  );

  it(
    "loads added packages through Node's native package loader",
    async () => {
      const root = path.join(workDir, 'node_modules');
      createEsmPackage(
        root,
        'plain-fixture',
        'export const authority = [typeof globalThis.nodeRepl, typeof process].join("/");',
      );
      await manager.addModuleRoot(root);
      const result = await run(
        'const fixture = await import("plain-fixture"); nodeRepl.write(fixture.authority);',
      );
      expect(texts(result)).toEqual(['undefined/object']);
    },
    TEST_TIMEOUT,
  );

  it(
    'disposes the process and temp directory and settles in-flight work',
    async () => {
      await run('nodeRepl.write("up");');
      const tmpDir = manager.getSessionTmpDir()!;
      const pending = run(
        'await new Promise((resolve) => setTimeout(resolve, 60_000));',
      );
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The exit event is the proof of termination; a PID number can be
      // recycled before any later probe reads it.
      const kernelExited = manager.waitForKernelExit(TEST_TIMEOUT);
      const queuedReset = manager.reset();
      const disposal = manager.dispose();

      expect((await pending).status).toBe('cancelled');
      await expect(queuedReset).rejects.toThrow(/disposed/);
      await disposal;
      expect(await kernelExited).toBe(true);
      expect(fs.existsSync(tmpDir)).toBe(false);
      await expect(run('1;')).rejects.toThrow(/disposed/);
    },
    TEST_TIMEOUT,
  );

  it(
    'retains a cold kernel if cancellation lands during startup',
    async () => {
      const controller = new AbortController();
      const pending = manager.exec({
        code: 'nodeRepl.write("must-not-run");',
        timeoutMs: EXEC_TIMEOUT,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 20);
      const cancelled = await pending;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.events).toEqual([]);
      expect(cancelled.stats.kernelReplaced).toBe(false);
      const pid = manager.getKernelPid();
      expect(pid).not.toBeNull();
      const alive = await run('nodeRepl.write("alive");');
      expect(texts(alive)).toEqual(['alive']);
      expect(alive.stats.pid).toBe(pid);
    },
    TEST_TIMEOUT,
  );

  if (process.platform !== 'win32') {
    it.each([false, true])(
      'retires a child from the live Unix kernel group (ignores TERM: %s)',
      async (ignoresTerm) => {
        const server = net.createServer();
        let peer: net.Socket | undefined;
        server.on('connection', (socket) => {
          peer = socket;
        });
        try {
          server.listen(0, '127.0.0.1');
          await once(server, 'listening');
          const address = server.address() as net.AddressInfo;
          const childCode = `
            const socket = require('node:net').connect(${address.port}, '127.0.0.1');
            process.on('SIGTERM', () => {
              if (${ignoresTerm}) socket.write('TERM');
              else socket.end('TERM', () => process.exit(0));
            });
            socket.on('close', () => process.exit(0));
          `;
          const [outcome, [connection]] = await Promise.all([
            run(`
              const { spawn } = await import('node:child_process');
              spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(childCode)}],
                { stdio: 'ignore' }).unref();
            `),
            once(server, 'connection', { signal: AbortSignal.timeout(10_000) }),
          ]);
          expect(outcome.status).toBe('ok');
          let received = '';
          connection.on('data', (chunk: Buffer) => {
            received += chunk.toString();
          });
          await Promise.all([
            manager.dispose(),
            once(connection, 'close', { signal: AbortSignal.timeout(5_000) }),
          ]);
          expect(received).toBe('TERM');
        } finally {
          peer?.destroy();
          server.close();
        }
      },
      TEST_TIMEOUT,
    );

    it.each([
      { name: 'reset', terminate: () => manager.reset() },
      {
        name: 'a timed-out cancellation barrier',
        terminate: async () => {
          const outcome = await run(
            'await nodeRepl.signal.waitUntil(new Promise(() => {}));',
            2_000,
          );
          expect(outcome.status).toBe('timeout');
          expect(outcome.stats.kernelReplaced).toBe(true);
        },
      },
    ])(
      'retires session-started processes on $name',
      async ({ terminate }) => {
        const server = net.createServer();
        let peer: net.Socket | undefined;
        server.on('connection', (socket) => {
          peer = socket;
        });
        try {
          server.listen(0, '127.0.0.1');
          await once(server, 'listening');
          const address = server.address() as net.AddressInfo;
          const childCode = `
            const socket = require('node:net').connect(${address.port}, '127.0.0.1');
            socket.on('close', () => process.exit(0));
            setInterval(() => {}, 1000);
          `;
          const [outcome, [connection]] = await Promise.all([
            run(`
              const { spawn } = await import('node:child_process');
              spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(childCode)}],
                { stdio: 'ignore' }).unref();
            `),
            once(server, 'connection', { signal: AbortSignal.timeout(10_000) }),
          ]);
          expect(outcome.status).toBe('ok');
          connection.on('error', () => undefined);
          // The child holds no other handle on this socket; the peer close
          // is observed only once the descendant itself is gone. The
          // subscription is armed before termination, or a fast exit fires
          // close first and the witness falsely times out.
          await Promise.all([
            terminate(),
            once(connection, 'close', {
              signal: AbortSignal.timeout(10_000),
            }),
          ]);
        } finally {
          peer?.destroy();
          server.close();
        }
      },
      TEST_TIMEOUT,
    );

    it(
      'exits an idle kernel on reset and disposal before any parent signal',
      async () => {
        await run('nodeRepl.write("up");');
        const ownedPids = new Set<number>([manager.getKernelPid()!]);
        const realKill = process.kill.bind(process);
        const parentSignals: Array<[number, unknown]> = [];
        const spy = vi
          .spyOn(process, 'kill')
          .mockImplementation((pid, signal) => {
            const targetsOwned = [...ownedPids].some(
              (owned) => pid === owned || pid === -owned,
            );
            if (
              targetsOwned &&
              (signal === 'SIGTERM' || signal === 'SIGKILL')
            ) {
              parentSignals.push([pid, signal]);
            }
            return realKill(pid, signal);
          });
        try {
          await manager.reset();
          await run('nodeRepl.write("up");');
          // The rebuilt kernel is a new process; without this the disposal
          // half of the witness would match nothing at all.
          ownedPids.add(manager.getKernelPid()!);
          await manager.dispose();
          expect(parentSignals).toEqual([]);
        } finally {
          spy.mockRestore();
        }
      },
      TEST_TIMEOUT,
    );
  }

  it(
    'clamps oversized timeouts and serializes concurrent calls',
    async () => {
      const largeTimeout = manager.exec({
        code: 'let order = "a"; nodeRepl.write(order);',
        timeoutMs: 2 ** 31 + 1000,
      });
      const second = run('nodeRepl.write(order += "b");');
      const third = run('nodeRepl.write(order += "c");');
      const [firstResult, secondResult, thirdResult] = await Promise.all([
        largeTimeout,
        second,
        third,
      ]);
      expect(texts(firstResult)).toEqual(['a']);
      expect(texts(secondResult)).toEqual(['ab']);
      expect(texts(thirdResult)).toEqual(['abc']);
    },
    TEST_TIMEOUT,
  );
});

async function prepareCuaFixture() {
  const root = path.join(workDir, 'node_modules');
  const fixtureDir = path.join(root, 'cua-fixture');
  fs.mkdirSync(fixtureDir, { recursive: true });
  // The registry artifact we ship, not a source checkout of the SDK.
  const cuaSource = path.join(
    fs.realpathSync(
      fileURLToPath(
        new URL('../node_modules/@qwen-code/cua-sdk/', import.meta.url),
      ),
    ),
    'computer-use',
  );
  for (const file of [
    'runtime.js',
    'index.js',
    'app.js',
    'browser.js',
    'documentation.js',
    'interface.json',
  ]) {
    fs.copyFileSync(path.join(cuaSource, file), path.join(fixtureDir, file));
  }
  fs.writeFileSync(
    path.join(fixtureDir, 'package.json'),
    JSON.stringify({
      name: 'cua-fixture',
      type: 'module',
      exports: { '.': './runtime.js', './computer': './index.js' },
    }),
  );
  await manager.addModuleRoot(root);
}

describe('CUA cell delivery lifecycle', () => {
  it('runs non-enumerable hooks inside their cell after success and errors', async () => {
    const first = await run(`
      nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => nodeRepl.write('cell end'));
      nodeRepl.write(Object.isFrozen(nodeRepl));
      nodeRepl.write(Object.getOwnPropertyDescriptor(nodeRepl, Symbol.for('qwen.nodeRepl.cellEnd')).enumerable);
      nodeRepl.write(Object.getOwnPropertyDescriptor(nodeRepl, Symbol.for('qwen.nodeRepl.cell')).enumerable);
    `);
    expect(first.status).toBe('ok');
    expect(texts(first)).toEqual(['true', 'false', 'false', 'cell end']);
    const failed = await run(`throw new Error('broken');`);
    expect(failed.status).toBe('error');
    expect(failed.error?.message).toBe('broken');
    expect(texts(failed)).toEqual(['cell end']);
  });

  it('keeps internal callback arguments and registration errors in the sandbox realm', async () => {
    const result = await run(`
      try { nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](null); }
      catch (error) { nodeRepl.write(error.constructor === Error); }
      nodeRepl[Symbol.for('qwen.nodeRepl.imageFilter')]((bytes, meta) => {
        nodeRepl.write(bytes.constructor === Uint8Array);
        nodeRepl.write(Object.getPrototypeOf(meta) === Object.prototype);
        return false;
      });
      await nodeRepl.emitImage('data:image/png;base64,${PNG_BASE64}', { tag: { source: 'cua.state', app: 'fixture' } });
    `);
    expect(result.status).toBe('ok');
    expect(texts(result)).toEqual(['true', 'true', 'true']);
    expect(result.events.some((event) => event.type === 'image')).toBe(false);
  });

  it('bounds synchronous and asynchronous hooks and suppresses their late output', async () => {
    const first = await run(`
      nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => { while (true) {} });
      nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](async () => {
        await new Promise(resolve => setTimeout(resolve, 500));
        nodeRepl.write('late hook output');
      });
      nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => { throw new Error('hook error'); });
      nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => nodeRepl.write('last hook'));
    `);
    expect(first.status).toBe('ok');
    expect(texts(first)).toEqual(['last hook']);
    expect(first.stats.durationMs).toBeLessThan(2500);
    const second = await run(
      `await new Promise(resolve => setTimeout(resolve, 600)); nodeRepl.write('next cell');`,
    );
    expect(second.status).toBe('ok');
    expect(texts(second)).toEqual(['next cell', 'last hook']);
  });

  it.each(['timeout', 'cancelled'] as const)(
    'flushes hooks with a total 200ms budget on %s',
    async (status) => {
      await run(`
      for (var index = 0; index < 3; index++) {
        let label = index;
        nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](async () => {
          if (!nodeRepl.signal.aborted) return;
          nodeRepl.write('cancel hook ' + label);
          await new Promise(resolve => setTimeout(resolve, 1000));
        });
      }
    `);
      const controller = new AbortController();
      const pending = manager.exec({
        code: 'await new Promise(resolve => setTimeout(resolve, 10000));',
        timeoutMs: status === 'timeout' ? 100 : EXEC_TIMEOUT,
        signal: controller.signal,
      });
      const timer =
        status === 'cancelled'
          ? setTimeout(() => controller.abort(), 100)
          : undefined;
      const result = await pending;
      clearTimeout(timer);
      expect(result.status).toBe(status);
      expect(texts(result)).toEqual(['cancel hook 0']);
      expect(result.stats.durationMs).toBeLessThan(2000);
      expect(result.stats.kernelReplaced).toBe(false);
      if (status === 'timeout')
        expect(result.error?.message).toContain(
          'Actions dispatched before cancellation may have taken effect',
        );
    },
  );

  it('stops cancelled hooks when the budget timer fires before the wall-clock deadline', async () => {
    const source = fs.readFileSync(
      new URL('./runtime/kernel.mjs', import.meta.url),
      'utf8',
    );
    const flushSource = source.slice(
      source.indexOf('async function flushCellEnd('),
      source.indexOf('\nasync function handleExec('),
    );
    const fix = 'if (cancellationBudget) deadline = -Infinity;';
    expect(flushSource).toContain(fix);
    const flushWith = async (source: string) => {
      const calls: string[] = [];
      const controller = new AbortController();
      controller.abort();
      let now = 1000;
      const flush = runInNewContext(`(${source})`, {
        Date: { now: () => now },
        cellEndHooks: [
          () => {
            calls.push('first');
            return new Promise(() => {});
          },
          () => calls.push('second'),
        ],
        asyncContext: {
          run: (_scope: unknown, callback: () => unknown) => callback(),
        },
        hostSetTimeout: (callback: () => void, budget: number) => {
          queueMicrotask(() => {
            now += budget - 1;
            callback();
          });
        },
        hostClearTimeout: () => {},
        // Keep the timer and clock ordering scripted. The real VM timeout
        // runner is exercised by the separate synchronous busy-loop cases.
        vm: {
          runInNewContext: (
            _source: string,
            { hook }: { hook: () => unknown },
          ) => hook(),
        },
      });
      await flush(
        {
          execId: 'fixture',
          abortController: controller,
          hookBarriers: new Set(),
        },
        true,
      );
      return calls;
    };
    expect(await flushWith(flushSource)).toEqual(['first']);
    // Control: without the fix the lagging clock admits the second hook.
    expect(await flushWith(flushSource.replace(fix, ''))).toEqual([
      'first',
      'second',
    ]);
  });

  it('starts the first hung hook after cancellation even when a busy loop spent the grace', async () => {
    const source = fs.readFileSync(
      new URL('./runtime/kernel.mjs', import.meta.url),
      'utf8',
    );
    const flushSource = source.slice(
      source.indexOf('async function flushCellEnd('),
      source.indexOf('\nasync function handleExec('),
    );
    const fix = [
      'if (budget <= 0 && cancellationBudget && !admittedCancelledHook) {',
      '        budget = 1;',
      '      }',
    ].join('\n');
    expect(flushSource).toContain(fix);
    const flushWith = async (source: string) => {
      const calls: string[] = [];
      const controller = new AbortController();
      let now = 1000;
      const flush = runInNewContext(`(${source})`, {
        Date: { now: () => now },
        cellEndHooks: [
          () => {
            calls.push('first');
            return new Promise(() => {});
          },
          () => calls.push('second'),
          () => calls.push('third'),
        ],
        asyncContext: {
          run: (_scope: unknown, callback: () => unknown) => callback(),
        },
        hostSetTimeout: (callback: () => void, budget: number) => {
          queueMicrotask(() => {
            // The hook timer fires 300ms late, past the grace the abort grants.
            now += 300 + budget;
            callback();
          });
        },
        hostClearTimeout: () => {},
        vm: { runInNewContext },
      });
      const pending = flush(
        {
          execId: 'fixture',
          abortController: controller,
          hookBarriers: new Set(),
        },
        false,
      );
      controller.abort();
      await pending;
      return calls;
    };
    expect(await flushWith(flushSource)).toEqual(['first', 'second']);
    // Control: without the fix the spent grace stops the second hook.
    expect(await flushWith(flushSource.replace(fix, ''))).toEqual(['first']);
  });

  it('applies the cancellation budget when a timeout arrives during normal cell-end hooks', async () => {
    await run(`
      var armHooks = false;
      for (var index = 0; index < 5; index++) {
        let label = index;
        nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](async () => {
          if (!armHooks) return;
          nodeRepl.write('hook ' + label);
          await new Promise(resolve => setTimeout(resolve, 1000));
        });
      }
    `);
    const result = await run('armHooks = true;', 100);
    expect(result.status).toBe('timeout');
    expect(result.stats.durationMs).toBeLessThan(600);
    expect(result.stats.kernelReplaced).toBe(false);
    expect(texts(result)).toEqual(['hook 0', 'hook 1']);
  });

  describe('work a cell-end hook dispatched', () => {
    // Node's own timers stand in for native completions: cancellation clears
    // sandbox timers, never these. The second barrier is registered by the
    // first one's continuation, after the hook budget and after any snapshot.
    const SETUP = `
      var { setTimeout: hostDelay } = await import('node:timers/promises');
      var hookWork = [];
      var armHookWork = false;
      var rolled = 1;
      nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => {
        if (!armHookWork) return;
        armHookWork = false;
        const signal = nodeRepl.signal;
        signal.waitUntil(hostDelay(250).then(() => {
          hookWork.push('first');
          signal.waitUntil(hostDelay(250).then(() => hookWork.push('second')));
        }));
      });
    `;

    it('holds the cell result until a late-registered hook barrier settles', async () => {
      expect((await run(SETUP)).status).toBe('ok');
      const cell = await run('rolled = 2; armHookWork = true;');
      expect(cell.status).toBe('ok');
      const after = await run(
        'nodeRepl.write(JSON.stringify({ hookWork, rolled }));',
      );
      expect(JSON.parse(texts(after)[0]!)).toEqual({
        hookWork: ['first', 'second'],
        rolled: 2,
      });
    });

    it('holds a cancelled cell for hook work and rolls its bindings back', async () => {
      expect((await run(SETUP)).status).toBe('ok');
      const controller = new AbortController();
      const pending = manager.exec({
        code: 'rolled = 2; armHookWork = true;',
        timeoutMs: EXEC_TIMEOUT,
        signal: controller.signal,
      });
      const timer = setTimeout(() => controller.abort(), 100);
      const cell = await pending;
      clearTimeout(timer);
      expect(cell.status).toBe('cancelled');
      expect(cell.stats.kernelReplaced).toBe(false);
      const after = await run(
        'nodeRepl.write(JSON.stringify({ hookWork, rolled }));',
      );
      expect(JSON.parse(texts(after)[0]!)).toEqual({
        hookWork: ['first', 'second'],
        rolled: 1,
      });
    });

    it('keeps failed-cell partial commits and flushes hooks once', async () => {
      expect((await run(SETUP)).status).toBe('ok');
      await run(
        "var flushes = 0; nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => { flushes++; });",
      );
      expect(texts(await run('nodeRepl.write(String(flushes));'))).toEqual([
        '1',
      ]);
      const failed = await run(
        'rolled = 3; armHookWork = true; const keptBeforeThrow = 1; throw new Error("boom"); const lost = 2;',
      );
      expect(failed.status).toBe('error');
      const after = await run(
        'nodeRepl.write(JSON.stringify({ hookWork, rolled, flushes, kept: typeof keptBeforeThrow, lost: typeof lost }));',
      );
      expect(JSON.parse(texts(after)[0]!)).toEqual({
        hookWork: ['first', 'second'],
        rolled: 3,
        // One flush per settled cell: registration, the read, the failure.
        flushes: 3,
        kept: 'number',
        lost: 'undefined',
      });
    });

    it('refuses desktop, managed I/O, and process calls from an active hook and drops unawaited hook timers', async () => {
      const result = await run(`
        var hookRefusals = [];
        var armRefusals = true;
        const probe = (label, run) =>
          Promise.resolve()
            .then(run)
            .then(
              () => hookRefusals.push(label + ':ran'),
              (error) => hookRefusals.push(label + ':' + error.code + ':' + /Cell-end hooks/.test(error.message)),
            );
        nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](async () => {
          if (!armRefusals) return;
          armRefusals = false;
          await probe('desktop', () => nodeRepl.desktop.status());
          await probe('io', () => nodeRepl.io.shell({}));
          await probe('process', () => nodeRepl.process.tree());
          await new Promise((resolve) =>
            setTimeout(
              () => resolve(probe('timer', () => nodeRepl.desktop.status())),
              0,
            ),
          );
          setTimeout(() => hookRefusals.push('late-timer:ran'), 0);
        });
      `);
      expect(result.status).toBe('ok');
      await new Promise((resolve) => setTimeout(resolve, 300));
      const after = await run('nodeRepl.write(JSON.stringify(hookRefusals));');
      expect(JSON.parse(texts(after)[0]!)).toEqual([
        'desktop:CAPABILITY_UNAVAILABLE:true',
        'io:CAPABILITY_UNAVAILABLE:true',
        'process:CAPABILITY_UNAVAILABLE:true',
        'timer:CAPABILITY_UNAVAILABLE:true',
      ]);
    });

    it.each(['ok', 'timeout', 'cancelled'] as const)(
      'prevents expired or %s hook continuations and timers from mutating later cell bindings',
      async (mode) => {
        expect(
          (
            await run(`
              let binding = 'baseline';
              const readBinding = () => binding;
              const hookCtl = { armSync: false, armAsync: false, release: null };
              nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => {
                if (!hookCtl.armSync) return;
                hookCtl.armSync = false;
                setTimeout(() => { binding = 'unawaited-timer'; }, 0);
                setImmediate(() => { binding = 'unawaited-immediate'; });
              });
              nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](async () => {
                if (!hookCtl.armAsync) return;
                hookCtl.armAsync = false;
                setTimeout(() => { binding = 'late-timer'; }, 250);
                setInterval(() => { binding = 'late-interval'; }, 250);
                await new Promise((resolve) => {
                  hookCtl.release = resolve;
                });
                setTimeout(() => { binding = 'post-expire-timer'; }, 0);
                binding = 'released-await';
              });
            `)
          ).status,
        ).toBe('ok');

        if (mode === 'ok') {
          const settled = await run(
            `binding = 'committed'; hookCtl.armSync = true; hookCtl.armAsync = true;`,
          );
          expect(settled.status).toBe('ok');
        } else {
          const controller = new AbortController();
          const pending = manager.exec({
            code: `binding = 'rolled-back'; hookCtl.armSync = true; hookCtl.armAsync = true; await new Promise(() => {});`,
            timeoutMs: mode === 'timeout' ? 100 : EXEC_TIMEOUT,
            signal: controller.signal,
          });
          const abortTimer =
            mode === 'cancelled'
              ? setTimeout(() => controller.abort(), 100)
              : undefined;
          const settled = await pending;
          clearTimeout(abortTimer);
          expect(settled.status).toBe(mode);
          expect(settled.stats.kernelReplaced).toBe(false);
        }

        const expectedAtEntry = mode === 'ok' ? 'committed' : 'baseline';
        const check = await run(`
          const { setTimeout: hostDelay } = await import('node:timers/promises');
          const entry = [binding, readBinding()];
          const armed = typeof hookCtl.release === 'function';
          binding = 'next-cell';
          if (armed) hookCtl.release();
          await Promise.resolve();
          await hostDelay(320);
          queueMicrotask(() => {});
          nodeRepl.write(JSON.stringify({
            armed,
            entry,
            after: [binding, readBinding()],
          }));
        `);
        expect(check.status).toBe('ok');
        expect(JSON.parse(texts(check)[0]!)).toEqual({
          armed: true,
          entry: [expectedAtEntry, expectedAtEntry],
          after: ['next-cell', 'next-cell'],
        });
      },
      TEST_TIMEOUT,
    );

    it.each(['ok', 'timeout', 'cancelled'] as const)(
      'prevents released Promise reactions and abort listeners from an ended %s cell hook from mutating later cell bindings',
      async (mode) => {
        expect(
          (
            await run(`
              const { EventEmitter, once } = await import('node:events');
              const { setTimeout: hostDelay } = await import('node:timers/promises');
              let binding = 'baseline';
              const attempts = [];
              const barrierDone = [];
              const readBinding = () => binding;
              const reactionCtl = {
                arm: false,
                resolveThen: null,
                rejectCatch: null,
                resolveFinally: null,
                emitter: new EventEmitter(),
                abortCtl: new AbortController(),
              };
              const thenGate = new Promise((resolve) => {
                reactionCtl.resolveThen = resolve;
              });
              const catchGate = new Promise((_resolve, reject) => {
                reactionCtl.rejectCatch = reject;
              });
              const finallyGate = new Promise((resolve) => {
                reactionCtl.resolveFinally = resolve;
              });
              const hostGate = once(reactionCtl.emitter, 'go');
              nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => {
                if (!reactionCtl.arm) return;
                reactionCtl.arm = false;
                const signal = nodeRepl.signal;
                let resolveSandboxBarrier;
                const sandboxBarrier = new Promise((resolve) => {
                  resolveSandboxBarrier = resolve;
                });
                signal.waitUntil(
                  Promise.all([
                    sandboxBarrier.then(() => barrierDone.push('sandbox')),
                    hostDelay(240).then(() => {
                      resolveSandboxBarrier();
                      barrierDone.push('host');
                    }),
                  ]),
                );
                Promise.resolve().then(() => {
                  attempts.push('unawaited-resolved');
                  binding = 'unawaited-resolved';
                });
                thenGate.then(() => {
                  attempts.push('late-then');
                  binding = 'late-then';
                });
                thenGate
                  .then(() => 'chained')
                  .then((value) => {
                    attempts.push('late-' + value);
                    binding = 'late-' + value;
                  });
                catchGate.catch(() => {
                  attempts.push('late-catch');
                  binding = 'late-catch';
                });
                finallyGate.finally(() => {
                  attempts.push('late-finally');
                  binding = 'late-finally';
                });
                hostGate.then(() => {
                  attempts.push('late-host-then');
                  binding = 'late-host-then';
                });
                reactionCtl.abortCtl.signal.addEventListener('abort', () => {
                  attempts.push('late-abort');
                  binding = 'late-abort';
                });
              });
            `)
          ).status,
        ).toBe('ok');

        if (mode === 'ok') {
          const settled = await run(
            `binding = 'committed'; reactionCtl.arm = true;`,
          );
          expect(settled.status).toBe('ok');
        } else {
          const controller = new AbortController();
          const pending = manager.exec({
            code: `binding = 'rolled-back'; reactionCtl.arm = true; await new Promise(() => {});`,
            timeoutMs: mode === 'timeout' ? 100 : EXEC_TIMEOUT,
            signal: controller.signal,
          });
          const abortTimer =
            mode === 'cancelled'
              ? setTimeout(() => controller.abort(), 100)
              : undefined;
          const settled = await pending;
          clearTimeout(abortTimer);
          expect(settled.status).toBe(mode);
          expect(settled.stats.kernelReplaced).toBe(false);
        }

        const expectedAtEntry = mode === 'ok' ? 'committed' : 'baseline';
        const check = await run(`
          const entry = [binding, readBinding()];
          binding = 'next-cell';
          reactionCtl.resolveThen('go');
          reactionCtl.rejectCatch(new Error('go'));
          reactionCtl.resolveFinally('go');
          reactionCtl.emitter.emit('go');
          reactionCtl.abortCtl.abort();
          for (let tick = 0; tick < 6; tick++) {
            await Promise.resolve();
          }
          nodeRepl.write(JSON.stringify({
            entry,
            after: [binding, readBinding()],
            attempts,
            barrierDone: [...barrierDone].sort(),
          }));
        `);
        expect(check.status).toBe('ok');
        expect(JSON.parse(texts(check)[0]!)).toEqual({
          entry: [expectedAtEntry, expectedAtEntry],
          after: ['next-cell', 'next-cell'],
          attempts: [],
          barrierDone: ['host', 'sandbox'],
        });
      },
      TEST_TIMEOUT,
    );

    it('preserves EventTarget removal identity and Promise iterable validation inside cell-end hooks', async () => {
      const setup = await run(`
        const { once, EventEmitter } = await import('node:events');
        const HostPromise = once(new EventEmitter(), 'probe').constructor;
        let armCheck = true;
          const observed = {
          withdrawnFn: 0,
          withdrawnCaptureObj: 0,
          keptActive: 1 - 1,
          sandboxRejections: [],
          hostRejections: [],
          sandboxCustomIterators: {},
          hostCustomIterators: {},
        };
        const exerciseCustomIterators = async (P) => {
          let nextReads = 0;
          let doneReads = 0;
          let valueReads = 0;
          let returnGetterReads = 0;
          const values = ['a', 'b', 'c'];
          const customIterable = {
            [Symbol.iterator]() {
              let index = 0;
              const iter = {};
              Object.defineProperty(iter, 'next', {
                get() {
                  nextReads += 1;
                  return () => {
                    const isDone = index >= values.length;
                    const current = values[index++];
                    const step = {};
                    Object.defineProperty(step, 'done', {
                      get() {
                        doneReads += 1;
                        return isDone;
                      },
                    });
                    if (!isDone) {
                      Object.defineProperty(step, 'value', {
                        get() {
                          valueReads += 1;
                          return P.resolve(current);
                        },
                      });
                    }
                    return step;
                  };
                },
              });
              Object.defineProperty(iter, 'return', {
                get() {
                  returnGetterReads += 1;
                  throw new Error('return getter must not be read on normal exhaustion');
                },
              });
              return iter;
            },
          };
          const allOut = await P.all(customIterable);
          const allCounts = {
            joined: allOut.join(','),
            nextReads,
            doneReads,
            valueReads,
            returnGetterReads,
          };
          const settledOut = await P.allSettled({
            [Symbol.iterator]() {
              let done = false;
              return {
                next() {
                  if (done) return { done: true, value: undefined };
                  done = true;
                  return { done: false, value: P.resolve('ok') };
                },
                get return() {
                  throw new Error('allSettled read return on exhaustion');
                },
              };
            },
          });
          const raceOut = await P.race({
            [Symbol.iterator]() {
              let done = false;
              return {
                next() {
                  if (done) return { done: true, value: undefined };
                  done = true;
                  return { done: false, value: P.resolve('won') };
                },
                get return() {
                  throw new Error('race read return on exhaustion');
                },
              };
            },
          });
          const anyOut = await P.any({
            [Symbol.iterator]() {
              let done = false;
              return {
                next() {
                  if (done) return { done: true, value: undefined };
                  done = true;
                  return { done: false, value: P.resolve('first') };
                },
                get return() {
                  throw new Error('any read return on exhaustion');
                },
              };
            },
          });
          return {
            ...allCounts,
            allSettled: settledOut.length === 1 && settledOut[0].status === 'fulfilled' ? settledOut[0].value : 'bad',
            race: raceOut,
            any: anyOut,
          };
        };
        nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](async () => {
          if (!armCheck) return;
          armCheck = false;
          const fnCtl = new AbortController();
          const onWithdrawn = () => {
            observed.withdrawnFn += 1;
          };
          fnCtl.signal.addEventListener('abort', onWithdrawn);
          fnCtl.signal.addEventListener('abort', onWithdrawn);
          fnCtl.signal.removeEventListener('abort', onWithdrawn);
          fnCtl.abort();

          const capCtl = new AbortController();
          const objListener = {
            handleEvent() {
              observed.withdrawnCaptureObj += 1;
            },
          };
          capCtl.signal.addEventListener('abort', objListener, { capture: true });
          capCtl.signal.removeEventListener('abort', objListener, true);
          capCtl.abort();

          const activeCtl = new AbortController();
          activeCtl.signal.addEventListener('abort', () => {
            observed.keptActive += 1;
          });
          activeCtl.abort();

          const inspectCombinator = async (label, run, isTypeError) =>
            Promise.race([
              run().then(
                () => label + ':resolved',
                (err) => label + ':' + isTypeError(err),
              ),
              Promise.resolve()
                .then(() => undefined)
                .then(() => undefined)
                .then(() => undefined)
                .then(() => label + ':pending'),
            ]);

          for (const [label, run] of [
            ['all', () => Promise.all({ length: 0 })],
            ['allSettled', () => Promise.allSettled({ length: 1, 0: 'x' })],
            ['race', () => Promise.race({ length: 0 })],
            ['any', () => Promise.any({ length: 0 })],
          ]) {
            observed.sandboxRejections.push(
              await inspectCombinator(label, run, (err) => err instanceof TypeError),
            );
          }

          for (const [label, run] of [
            ['all', () => HostPromise.all({ length: 0 })],
            ['allSettled', () => HostPromise.allSettled({ length: 1, 0: 'x' })],
            ['race', () => HostPromise.race({ length: 0 })],
            ['any', () => HostPromise.any({ length: 0 })],
          ]) {
            observed.hostRejections.push(
              await inspectCombinator(label, run, (err) => err?.name === 'TypeError'),
            );
          }

          observed.sandboxCustomIterators = await exerciseCustomIterators(Promise).catch(
            (err) => ({ threw: String(err?.message ?? err) }),
          );
          observed.hostCustomIterators = await exerciseCustomIterators(HostPromise).catch(
            (err) => ({ threw: String(err?.message ?? err) }),
          );
        });
      `);
      expect(setup.status).toBe('ok');
      const verify = await run('nodeRepl.write(JSON.stringify(observed));');
      expect(verify.status).toBe('ok');
      const expectedCustomIteratorResult = {
        joined: 'a,b,c',
        nextReads: 1,
        doneReads: 4,
        valueReads: 3,
        returnGetterReads: 0,
        allSettled: 'ok',
        race: 'won',
        any: 'first',
      };
      expect(JSON.parse(texts(verify)[0]!)).toEqual({
        withdrawnFn: 0,
        withdrawnCaptureObj: 0,
        keptActive: 1,
        sandboxRejections: [
          'all:true',
          'allSettled:true',
          'race:true',
          'any:true',
        ],
        hostRejections: [
          'all:true',
          'allSettled:true',
          'race:true',
          'any:true',
        ],
        sandboxCustomIterators: expectedCustomIteratorResult,
        hostCustomIterators: expectedCustomIteratorResult,
      });
    });

    it(
      'deduplicates, unregisters, and bounds hook and image-filter registrations with a normal aggregate flush budget',
      async () => {
        const reg = await run(`
          let hookRuns = 0;
          let filterRuns = 0;
          const sameHook = () => { hookRuns += 1; };
          const sameFilter = () => { filterRuns += 1; return true; };
          const offHookA = nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](sameHook);
          const offHookB = nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](sameHook);
          const offFilterA = nodeRepl[Symbol.for('qwen.nodeRepl.imageFilter')](sameFilter);
          const offFilterB = nodeRepl[Symbol.for('qwen.nodeRepl.imageFilter')](sameFilter);
          await nodeRepl.emitImage('data:image/png;base64,${PNG_BASE64}');
          nodeRepl.write(JSON.stringify({
            realmSafe: offHookA.constructor === Function && offFilterA.constructor === Function,
            filterRuns,
          }));
          offHookB();
          offFilterB();
        `);
        expect(reg.status).toBe('ok');
        expect(JSON.parse(texts(reg)[0]!)).toEqual({
          realmSafe: true,
          filterRuns: 1,
        });

        const afterUnregister = await run(`
          await nodeRepl.emitImage('data:image/png;base64,${PNG_BASE64}');
          let hookCapError = null;
          let filterCapError = null;
          const hookDisposers = [];
          const filterDisposers = [];
          for (let i = 0; i < 32; i++) {
            hookDisposers.push(nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => {}));
            filterDisposers.push(nodeRepl[Symbol.for('qwen.nodeRepl.imageFilter')](() => true));
          }
          try {
            nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](() => {});
          } catch (error) {
            hookCapError = error instanceof Error && /at most 32/.test(error.message);
          }
          try {
            nodeRepl[Symbol.for('qwen.nodeRepl.imageFilter')](() => true);
          } catch (error) {
            filterCapError = error instanceof Error && /at most 32/.test(error.message);
          }
          for (const off of hookDisposers) off();
          for (const off of filterDisposers) off();
          nodeRepl.write(JSON.stringify({ hookRuns, filterRuns, hookCapError, filterCapError }));
        `);
        expect(afterUnregister.status).toBe('ok');
        expect(JSON.parse(texts(afterUnregister)[0]!)).toEqual({
          hookRuns: 0,
          filterRuns: 1,
          hookCapError: true,
          filterCapError: true,
        });

        await run(`
          var slowArmed = false;
          var slowStarted = 0;
          for (let i = 0; i < 8; i++) {
            nodeRepl[Symbol.for('qwen.nodeRepl.cellEnd')](async () => {
              if (!slowArmed) return;
              slowStarted += 1;
              await new Promise((resolve) => setTimeout(resolve, 500));
            });
          }
        `);
        const bounded = await run(`slowArmed = true; slowStarted = 0;`);
        expect(bounded.status).toBe('ok');
        expect(bounded.stats.durationMs).toBeLessThan(1500);
        const summary = await run(
          `slowArmed = false; nodeRepl.write(JSON.stringify({ slowStarted }));`,
        );
        const { slowStarted } = JSON.parse(texts(summary)[0]!) as {
          slowStarted: number;
        };
        expect(slowStarted).toBeGreaterThanOrEqual(4);
        expect(slowStarted).toBeLessThanOrEqual(6);
      },
      TEST_TIMEOUT,
    );
  });

  it('returns omitted tags on the next cell and clears them after consumption or reset', async () => {
    const tag = { source: 'cua.state' as const, app: 'fixture' };
    const initial = await run(
      `nodeRepl.write('x'.repeat(50000), { tag: ${JSON.stringify(tag)} });`,
    );
    expect(initial.events[0].tag).toEqual(tag);
    convertOutcomeToMcpResult(initial, (tags) =>
      manager.recordDroppedTags(tags, initial.stats.generation),
    );
    const next = await run(
      `nodeRepl.write(JSON.stringify(nodeRepl[Symbol.for('qwen.nodeRepl.cell')]));`,
    );
    expect(JSON.parse(texts(next)[0]).droppedTags).toEqual([tag]);
    const consumed = await run(
      `nodeRepl.write(JSON.stringify(nodeRepl[Symbol.for('qwen.nodeRepl.cell')].droppedTags));`,
    );
    expect(texts(consumed)).toEqual(['[]']);
    manager.recordDroppedTags([tag], initial.stats.generation);
    await manager.reset();
    const reset = await run(
      `nodeRepl.write(JSON.stringify(nodeRepl[Symbol.for('qwen.nodeRepl.cell')].droppedTags));`,
    );
    expect(texts(reset)).toEqual(['[]']);
  });

  it('also reports tags dropped by raw text and image sanity limits', async () => {
    const result = await run(`
      nodeRepl.write('x'.repeat(8 * 1024 * 1024 + 1), { tag: { source: 'cua.state', app: 'raw-text' } });
      for (var i = 0; i < 65; i++) await nodeRepl.emitImage('data:image/png;base64,${PNG_BASE64}', { tag: { source: 'cua.state', app: 'raw-image' } });
    `);
    expect(result.status).toBe('ok');
    expect(result.rawTextTruncated).toBe(true);
    expect(result.imagesDropped).toBe(1);
    const next = await run(
      `nodeRepl.write(JSON.stringify(nodeRepl[Symbol.for('qwen.nodeRepl.cell')].droppedTags));`,
    );
    expect(
      JSON.parse(texts(next)[0])
        .map((tag: { app: string }) => tag.app)
        .sort(),
    ).toEqual(['raw-image', 'raw-text']);
  });

  it('bounds tags and advisories past the raw text cap and still delivers a terminal result', async () => {
    const collectText = vi.spyOn(
      manager as unknown as { collectText: (...args: unknown[]) => void },
      'collectText',
    );
    const result = await run(`
      nodeRepl.write('x'.repeat(8 * 1024 * 1024)); nodeRepl.write('x'.repeat(8 * 1024 * 1024));
      var wide = 'y'.repeat(1000);
      for (var i = 0; i < 5000; i++) nodeRepl.write('state', { tag: { source: 'cua.state', app: wide + i } });
      for (var i = 0; i < 5000; i++) nodeRepl.write('', { advisory: { items: ['click ' + i], count: 2 } });
    `);
    expect(result.status).toBe('ok');
    expect(result.rawTextTruncated).toBe(true);
    expect(result.advisory).toEqual({
      items: ['click 0', 'click 1', 'click 2', 'click 3', 'click 4'],
      count: 10_000,
    });
    expect(
      collectText.mock.calls.filter((call) => call[5] !== undefined),
    ).toHaveLength(6);
    const next = await run(
      `nodeRepl.write(JSON.stringify(nodeRepl[Symbol.for('qwen.nodeRepl.cell')].droppedTags.map(tag => Number(tag.app.slice(1000)))));`,
    );
    const apps = JSON.parse(texts(next)[0]) as number[];
    expect(apps).toHaveLength(MAX_DROPPED_TAGS);
    expect(apps.at(-1)).toBe(4999);

    manager.recordDroppedTags(
      Array.from({ length: 100 }, (_, index) => ({
        source: 'cua.state' as const,
        app: `host-${index}`,
      })),
      next.stats.generation,
    );
    const host = await run(
      `nodeRepl.write(JSON.stringify(nodeRepl[Symbol.for('qwen.nodeRepl.cell')].droppedTags.map(tag => tag.app)));`,
    );
    const hostApps = JSON.parse(texts(host)[0]) as string[];
    expect(hostApps).toHaveLength(MAX_DROPPED_TAGS);
    expect(hostApps.at(-1)).toBe('host-99');
  });

  it('uses the actual facade image filter and cell-end flush on a frozen kernel runtime', async () => {
    await prepareCuaFixture();
    const result = await run(`
      var { createCua } = await import('cua-fixture');
      var { ComputerUse } = await import('cua-fixture/computer');
      var nativeRequests = [];
      var fixtureCua = createCua(nodeRepl, { computer: new ComputerUse({ callTool(name, raw) {
        nativeRequests.push(JSON.parse(raw));
        return { text: name === 'click' ? 'click(1): uncertain' : 'AX',
          structuredJson: JSON.stringify({ app: 'fixture', name: 'Fixture' }),
          images: name.includes('screenshot') ? [{ mimeType: 'image/png', dataBase64: '${PNG_BASE64}' }] : [] };
      } }) });
      var fixtureApp = await fixtureCua.getApp('Fixture');
      await nodeRepl.emitImage(await fixtureApp.getScreenshot());
      await fixtureApp.click(1);
    `);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('ok');
    expect(
      result.events.filter((event) => event.type === 'image'),
    ).toHaveLength(1);
    expect(texts(result)).toContain('(image already shown)');
    expect(texts(result).at(-1)).toContain('Fixture: click(1): uncertain');
    const next = await run(`await fixtureApp.getScreenshot();`);
    expect(next.status).toBe('ok');
    expect(next.events.filter((event) => event.type === 'image')).toHaveLength(
      1,
    );
    expect(texts(next).some((text) => text.includes('uncertain'))).toBe(false);
    const omitted = await run(
      `await fixtureApp.getAXState(); nodeRepl.write('x'.repeat(50000));`,
    );
    convertOutcomeToMcpResult(omitted, (tags) =>
      manager.recordDroppedTags(tags, omitted.stats.generation),
    );
    const restored = await run(
      `await fixtureApp.getAXState(); nodeRepl.write(JSON.stringify(nativeRequests.at(-1)));`,
    );
    expect(restored.status).toBe('ok');
    expect(JSON.parse(texts(restored).at(-1)!)).toMatchObject({
      deliver: true,
      force_full: true,
    });
  });
  it.each(['model', 'kernel', 'host'] as const)(
    'preserves bounded delivery facts across the %s text budget with the actual facade',
    async (limit) => {
      await prepareCuaFixture();
      const initial = await run(`
        var { createCua } = await import('cua-fixture');
        var { ComputerUse } = await import('cua-fixture/computer');
        var budgetCua = createCua(nodeRepl, { computer: new ComputerUse({ callTool(name) {
          return { text: name === 'click' ? 'click(1): uncertain' : 'AX',
            structuredJson: JSON.stringify({ app: 'fixture', name: 'Fixture' }) };
        } }) });
        var budgetApp = await budgetCua.getApp('Fixture', { emit: false });
      `);
      expect(initial.status).toBe('ok');
      const rawNoise =
        limit === 'kernel'
          ? `nodeRepl.write('x'.repeat(8 * 1024 * 1024)); nodeRepl.write('x'.repeat(8 * 1024 * 1024));`
          : limit === 'host'
            ? `var outputFs = await import('node:fs'); var hostNoise = Buffer.from('x'.repeat(17 * 1024 * 1024)); var offset = 0; while (offset < hostNoise.length) { try { offset += outputFs.writeSync(1, hostNoise, offset, Math.min(65536, hostNoise.length - offset)); } catch (error) { if (error.code !== 'EAGAIN') throw error; await new Promise(resolve => setTimeout(resolve, 1)); } } await new Promise(resolve => setTimeout(resolve, 100));`
            : '';
      const result = await run(`
        ${rawNoise}
        for (var i = 0; i < 10; i++) await budgetApp.click(1);
        await budgetApp.getAXState();
        for (var i = 0; i < 10; i++) await budgetApp.click(1);
        await budgetApp.getAXState();
        ${limit === 'model' ? "nodeRepl.write('x'.repeat(50000));" : ''}
      `);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe('ok');
      expect(result.advisory?.count).toBe(20);
      expect(result.advisory?.items).toHaveLength(5);
      const dropped: string[] = [];
      const converted = convertOutcomeToMcpResult(result, (tags) =>
        dropped.push(...tags.map((tag) => tag.app)),
      );
      const visible = converted.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
      expect(visible.match(/Sent but not confirmed:/g)).toHaveLength(1);
      expect(visible).toContain('Fixture: click(1): uncertain');
      expect(visible).toContain('and 15 more');
      expect(visible).toContain('Observe before retrying');
      expect(visible).not.toContain('The state below');
      expect(estimateTextTokenUnits(visible)).toBeLessThanOrEqual(
        MAX_MODEL_TEXT_TOKENS * TOKEN_ESTIMATE_UNITS_PER_TOKEN,
      );
      expect(result.rawTextTruncated).toBe(limit !== 'model');
      if (limit === 'model') expect(dropped).toEqual(['fixture']);
      const next = await run(`nodeRepl.write('next');`);
      expect(next.advisory).toBeUndefined();
      expect(texts(next)).toEqual(['next']);
    },
    TEST_TIMEOUT,
  );

  it('rejects malformed advisory metadata and bounds its text in the sandbox realm', async () => {
    const result = await run(`
      for (var meta of [
        { advisory: { items: [], count: 0 } },
        { advisory: { items: ['x'], count: -1 } },
        { advisory: { items: ['x'], count: 1.5 } },
        { advisory: { items: ['x'.repeat(513)], count: 1 } },
        { advisory: { items: ['x'], count: 1, extra: true } },
        { advisory: { items: ['x'], count: 1 }, tag: { source: 'cua.state', app: 'fixture' } },
      ]) {
        try { nodeRepl.write('bad', meta); }
        catch (error) { nodeRepl.write(error.constructor === Error); }
      }
      try { nodeRepl.write('x'.repeat(4097), { advisory: { items: ['x'], count: 1 } }); }
      catch (error) { nodeRepl.write(error.constructor === Error); }
    `);
    expect(result.status).toBe('ok');
    expect(result.advisory).toBeUndefined();
    expect(texts(result)).toEqual(Array(7).fill('true'));
  });

  it('cancels an action wait after native cleanup and preserves its advisory before the terminal result', async () => {
    await prepareCuaFixture();
    const initial = await run(`
      var { createCua } = await import('cua-fixture');
      var { ComputerUse } = await import('cua-fixture/computer');
      var nativeTimers = await import('node:timers/promises');
      var nativeState = { mutated: false, cancelled: false, cancelledId: null, waitId: null };
      var nativeWaiter;
      var cancelledResult = { isError: true, text: 'Wait cancelled', structuredJson: JSON.stringify({ code: 'call_cancelled', sent: true, delivery: 'delivery_uncertain', retry: 'unsafe', advisory: 'click(1): delivery not confirmed' }) };
      var cancellationCua = createCua(nodeRepl, { computer: new ComputerUse({ callTool(name, raw) {
        var args = JSON.parse(raw);
        if (name === 'click') {
          nativeState.waitId = args.wait_id;
          return nativeTimers.setTimeout(250).then(() => {
            nativeState.mutated = true;
            return nativeState.cancelled ? cancelledResult : new Promise(resolve => { nativeWaiter = resolve; });
          });
        }
        if (name === 'cancel_wait') {
          nativeState.cancelledId = args.wait_id;
          nativeState.cancelled = true;
          nativeWaiter?.(cancelledResult);
          return { text: '' };
        }
        return { text: 'AX', structuredJson: JSON.stringify({ app: 'fixture', name: 'Fixture' }) };
      } }) });
      var cancellationApp = await cancellationCua.getApp('Fixture');
    `);
    expect(initial.error).toBeUndefined();
    expect(initial.status).toBe('ok');
    const result = await run(
      `await cancellationApp.click(1, { waitFor: { text: 'Saved' } });`,
      100,
    );
    expect(result.status).toBe('timeout');
    expect(result.stats.durationMs).toBeGreaterThanOrEqual(240);
    expect(result.stats.durationMs).toBeLessThan(2000);
    expect(result.stats.kernelReplaced).toBe(false);
    expect(texts(result)).toHaveLength(1);
    expect(texts(result)[0]).toContain(
      'Fixture: click(1): delivery not confirmed',
    );
    expect(texts(result)[0]).toContain('Observe before retrying');
    const next = await run(`nodeRepl.write(JSON.stringify(nativeState));`);
    const state = JSON.parse(texts(next)[0]);
    expect(state.mutated).toBe(true);
    expect(state.cancelled).toBe(true);
    expect(state.cancelledId).toBe(state.waitId);
  });
});
