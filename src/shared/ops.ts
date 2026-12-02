import { E2kError } from './errors.ts';
import { bool, httpUrl, int, oneOf, plainObject, str } from './validate.ts';

// step 里的操作（设计 5.6）。校验只用 validate.ts 的小函数拼；多余的键一律拒绝，报错只说字段名。

export type Target = string;   // 快照里的引用（/^(f\d+)?e\d+$/），或选择器字符串，长度 1..500
export interface Viewport { width: number; height: number }   // 宽 320..3840，高 240..2160
export type AssertKind = 'text' | 'count' | 'css' | 'url' | 'visible';
export type ShotFormat = 'jpeg' | 'png';
export type GotoWait = 'commit' | 'domcontentloaded' | 'load';
export const GOTO_WAITS: readonly GotoWait[] = ['commit', 'domcontentloaded', 'load'];
export type Cmp = 'eq' | 'ne' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte';
export type WaitCond = { text: string } | { target: Target; state: 'visible' | 'hidden' } | { urlContains: string } | { ms: number } | { idle: number };
export type Op =
  | { op: 'snapshot'; depth?: number }
  | { op: 'text'; target?: Target; max?: number }
  | { op: 'screenshot'; fullPage?: boolean; label?: string; target?: Target; format?: ShotFormat; mask?: Target[] }
  | { op: 'console' } | { op: 'network'; urlContains?: string; method?: string; sinceSeq?: number; limit?: number }
  | { op: 'click'; target: Target } | { op: 'hover'; target: Target }
  | { op: 'fill'; target: Target; value: string }
  | { op: 'press'; key: string; target?: Target }
  | { op: 'scroll'; target?: Target; dx?: number; dy?: number }
  | { op: 'goto'; url: string; waitUntil?: GotoWait; timeoutMs?: number }
  | { op: 'viewport'; width: number; height: number }
  | { op: 'wait'; for: WaitCond; timeoutMs?: number }
  | { op: 'assert'; kind: AssertKind; target?: Target; property?: string; cmp: Cmp; expected: string | number | boolean }
  | { op: 'eval'; js: string };

type OpName = Op['op'];

// 没有正则比较：不把外部输入当正则用。
export const CMP_BY_KIND: Record<AssertKind, readonly Cmp[]> = Object.freeze({
  text: Object.freeze(['eq', 'ne', 'contains'] as const),
  url: Object.freeze(['eq', 'ne', 'contains'] as const),
  count: Object.freeze(['eq', 'ne', 'gt', 'gte', 'lt', 'lte'] as const),
  visible: Object.freeze(['eq', 'ne'] as const),
  css: Object.freeze(['eq', 'ne', 'gt', 'gte', 'lt', 'lte'] as const),
});

export const READ_OPS: ReadonlySet<OpName> = new Set<OpName>(['snapshot', 'text', 'screenshot', 'console', 'network']);

const REF = /^(f\d+)?e\d+$/;
const KEY = /^[\x21-\x7E]{1,50}$/;
const CSS_PROPERTY = /^[a-z-]{1,40}$/;
// label 会进截图的文件名：只放小写字母、数字和连字符，首字符不能是连字符。
const SHOT_LABEL = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_MASK = 10;
const MAX_OPS = 50;
const MAX_EXPECTED_TEXT = 2000;

export function isRef(t: Target): boolean {
  return REF.test(t);
}

const KEYS_BY_OP: Record<OpName, readonly string[]> = {
  snapshot: ['op', 'depth'],
  text: ['op', 'target', 'max'],
  screenshot: ['op', 'fullPage', 'label', 'target', 'format', 'mask'],
  console: ['op'],
  network: ['op', 'urlContains', 'method', 'sinceSeq', 'limit'],
  click: ['op', 'target'],
  hover: ['op', 'target'],
  fill: ['op', 'target', 'value'],
  press: ['op', 'key', 'target'],
  scroll: ['op', 'target', 'dx', 'dy'],
  goto: ['op', 'url', 'waitUntil', 'timeoutMs'],
  viewport: ['op', 'width', 'height'],
  wait: ['op', 'for', 'timeoutMs'],
  assert: ['op', 'kind', 'target', 'property', 'cmp', 'expected'],
  eval: ['op', 'js'],
};
export const OP_NAMES = Object.keys(KEYS_BY_OP) as OpName[];
const ALL_OP_KEYS = [...new Set(Object.values(KEYS_BY_OP).flat())];

const IDLE_MIN_SLACK_MS = 500;
const MAX_WAIT_MS = 10000;
const WAIT_VARIANTS: readonly (readonly string[])[] = [['text'], ['target', 'state'], ['urlContains'], ['ms'], ['idle']];
const ALL_WAIT_KEYS = WAIT_VARIANTS.flat();

function target(v: unknown, name: string): Target {
  return str(v, name, { min: 1, max: 500 });
}

function screenshotOp(o: Record<string, unknown>, name: string): Op {
  const fullPage = o.fullPage === undefined ? undefined : bool(o.fullPage, `${name}.fullPage`);
  const tgt = o.target === undefined ? undefined : target(o.target, `${name}.target`);
  if (fullPage === true && tgt !== undefined) throw new E2kError('usage', `${name}: fullPage and target cannot be used together`);
  let mask: Target[] | undefined;
  if (o.mask !== undefined) {
    if (!Array.isArray(o.mask) || o.mask.length < 1 || o.mask.length > MAX_MASK) throw new E2kError('usage', `${name}.mask must be an array of 1-${MAX_MASK} targets`);
    mask = o.mask.map((t: unknown, i) => target(t, `${name}.mask[${i}]`));
  }
  return present({
    op: 'screenshot',
    fullPage,
    label: o.label === undefined ? undefined : str(o.label, `${name}.label`, { min: 1, max: 40, pattern: SHOT_LABEL }),
    target: tgt,
    format: o.format === undefined ? undefined : oneOf(o.format, `${name}.format`, ['jpeg', 'png'] as const),
    mask,
  });
}

function waitCond(v: unknown, name: string): WaitCond {
  const o = plainObject(v, name, ALL_WAIT_KEYS);
  const first = Object.keys(o)[0] ?? '';
  // 由第一个键定变体，再按这个变体的键重新检查：混了别的变体的键、或一个键都没有，都拒绝。
  const variant = WAIT_VARIANTS.find((keys) => keys.includes(first));
  if (variant === undefined) throw new E2kError('usage', `${name} must have exactly one of: text, target and state, urlContains, ms, idle`);
  plainObject(o, name, variant);
  if ('text' in o) return { text: str(o.text, `${name}.text`, { min: 1, max: 500 }) };
  if ('urlContains' in o) return { urlContains: str(o.urlContains, `${name}.urlContains`, { min: 1, max: 500 }) };
  if ('ms' in o) {
    // 越界的另给一句出路：长等待改用 timeoutMs 配条件，不靠死等。消息只说字段名，不回显值。
    if (typeof o.ms === 'number' && Number.isSafeInteger(o.ms) && (o.ms < 0 || o.ms > MAX_WAIT_MS)) {
      throw new E2kError('usage', `${name}.ms must be between 0 and ${MAX_WAIT_MS}; 改用 timeoutMs，或 wait text/target/idle`);
    }
    return { ms: int(o.ms, `${name}.ms`, { min: 0, max: MAX_WAIT_MS }) };
  }
  if ('idle' in o) return { idle: int(o.idle, `${name}.idle`, { min: 100, max: 10000 }) };   // 安静窗口（毫秒）
  return { target: target(o.target, `${name}.target`), state: oneOf(o.state, `${name}.state`, ['visible', 'hidden'] as const) };
}

function expectedFor(kind: AssertKind, v: unknown, name: string): string | number | boolean {
  switch (kind) {
    case 'count':
      return int(v, name, { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER });
    case 'visible':
      return bool(v, name);
    case 'css':
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) throw new E2kError('usage', `${name} must be a finite number or a string`);
        return v;
      }
      if (typeof v !== 'string') throw new E2kError('usage', `${name} must be a finite number or a string`);
      return str(v, name, { max: MAX_EXPECTED_TEXT });
    case 'text':
    case 'url':
      return str(v, name, { max: MAX_EXPECTED_TEXT });
  }
}

// 只放值不是 undefined 的键：返回值和输入逐键一致，可选字段没给就不出现。
function present<T extends Op>(x: T): T {
  return Object.fromEntries(Object.entries(x).filter(([, val]) => val !== undefined)) as T;
}

function assertOp(o: Record<string, unknown>, name: string): Op {
  const kind = oneOf(o.kind, `${name}.kind`, ['text', 'count', 'css', 'url', 'visible'] as const);
  if (kind === 'url' && o.target !== undefined) throw new E2kError('usage', `${name}.target is not allowed when kind is url`);
  if (kind !== 'css' && o.property !== undefined) throw new E2kError('usage', `${name}.property is only allowed when kind is css`);
  return present({
    op: 'assert',
    kind,
    target: kind === 'url' ? undefined : target(o.target, `${name}.target`),
    property: kind === 'css' ? str(o.property, `${name}.property`, { max: 40, pattern: CSS_PROPERTY }) : undefined,
    cmp: oneOf(o.cmp, `${name}.cmp`, CMP_BY_KIND[kind]),
    expected: expectedFor(kind, o.expected, `${name}.expected`),
  });
}

function validateOp(v: unknown, name: string): Op {
  const raw = plainObject(v, name, ALL_OP_KEYS);
  const op = oneOf(raw.op, `${name}.op`, OP_NAMES);
  const o = plainObject(raw, name, KEYS_BY_OP[op]);
  const optTarget = (): Target | undefined => (o.target === undefined ? undefined : target(o.target, `${name}.target`));
  const optInt = (key: string, min: number, max: number): number | undefined =>
    (o[key] === undefined ? undefined : int(o[key], `${name}.${key}`, { min, max }));

  switch (op) {
    case 'snapshot':
      return present({ op, depth: optInt('depth', 1, 50) });
    case 'text':
      return present({ op, target: optTarget(), max: optInt('max', 1, 20000) });
    case 'screenshot':
      return screenshotOp(o, name);
    case 'console':
      return { op };
    case 'network':
      return present({
        op,
        urlContains: o.urlContains === undefined ? undefined : str(o.urlContains, `${name}.urlContains`, { min: 1, max: 200 }),
        method: o.method === undefined ? undefined : str(o.method, `${name}.method`, { min: 1, max: 10 }),
        sinceSeq: optInt('sinceSeq', 1, Number.MAX_SAFE_INTEGER),
        limit: optInt('limit', 1, 200),
      });
    case 'click':
    case 'hover':
      return { op, target: target(o.target, `${name}.target`) };
    case 'fill':
      return { op, target: target(o.target, `${name}.target`), value: str(o.value, `${name}.value`, { max: 10000 }) };
    case 'press':
      return present({ op, key: str(o.key, `${name}.key`, { min: 1, max: 50, pattern: KEY }), target: optTarget() });
    case 'scroll':
      return present({ op, target: optTarget(), dx: optInt('dx', -10000, 10000), dy: optInt('dy', -10000, 10000) });
    case 'goto':
      return present({
        op, url: httpUrl(o.url, `${name}.url`),
        waitUntil: o.waitUntil === undefined ? undefined : oneOf(o.waitUntil, `${name}.waitUntil`, GOTO_WAITS),
        timeoutMs: optInt('timeoutMs', 1000, 60000),
      });
    case 'viewport':
      return { op, width: int(o.width, `${name}.width`, { min: 320, max: 3840 }), height: int(o.height, `${name}.height`, { min: 240, max: 2160 }) };
    case 'wait': {
      const cond = waitCond(o.for, `${name}.for`);
      const timeoutMs = optInt('timeoutMs', 0, 60000);
      // 超时给不出一个完整的安静窗口外加余量，永远等不到：当场拒绝，不等到超时才发现。
      if ('idle' in cond && timeoutMs !== undefined && timeoutMs < cond.idle + IDLE_MIN_SLACK_MS) throw new E2kError('usage', `${name}.timeoutMs must be at least 500 more than for.idle`);
      return present({ op, for: cond, timeoutMs });
    }
    case 'assert':
      return assertOp(o, name);
    case 'eval':
      return { op, js: str(o.js, `${name}.js`, { min: 1, max: 20000 }) };
  }
}

// 报全（R23）：每个 op 校验到第一处错，一批最多列 MAX_REPORTED 个 op 的错，用 `；` 连成一条 usage。
// 每条都是 validateOp 抛的消息（只有字段名和要求），不回显原值；不是 usage 的错（不该有）原样抛。
const MAX_REPORTED = 10;

export function validateOps(v: unknown): Op[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_OPS) throw new E2kError('usage', `ops must be an array of 1-${MAX_OPS} operations`);
  const out: Op[] = [];
  const errors: string[] = [];
  for (const [i, op] of v.entries()) {
    try {
      out.push(validateOp(op, `ops[${i}]`));
    } catch (e) {
      if (!(e instanceof E2kError) || e.code !== 'usage') throw e;
      errors.push(e.message);
      if (errors.length >= MAX_REPORTED) break;
    }
  }
  if (errors.length > 0) throw new E2kError('usage', errors.join('；'));
  return out;
}
