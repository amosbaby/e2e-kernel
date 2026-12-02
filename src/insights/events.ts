import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { RunResult } from '../report/result.ts';
import { ERROR_CODES } from '../shared/errors.ts';
import type { ErrorCode } from '../shared/errors.ts';
import { ensurePrivateDir, resolveInside } from '../shared/paths.ts';
import type { Home } from '../shared/paths.ts';
import { factsOf, RULE_IDS } from './analyze.ts';
import type { Insight } from './types.ts';

// 跨会话事件文件 $E2K_HOME/insights/events.jsonl：只存计数和枚举。事件按白名单构造（makeEvent）：字段表固定，
// 每个字段有类型（枚举、整数、固定格式 id），任何一个不符、缺必填、多出字段，整条事件丢掉；不走「先收集原文再脱敏」。
// 不放：URL、主机名、选择器、eval 源码、fill 的值、页面文字、会话名、账号、cookie、令牌、请求和响应体、错误消息原文。
// 文件只用来展示：内核启动、批准、规则的任何路径都不读它。所有读写出错一律吞掉。

export const EVENTS_DIR = 'insights';
export const EVENTS_FILE = 'events.jsonl';
export const EVENTS_ROLLED = 'events.jsonl.1';
export const MAX_EVENTS_BYTES = 1024 * 1024;     // 单个文件上限，满了滚成 .1（只留一份）
export const MAX_AGE_MS = 90 * 24 * 3600 * 1000; // 读的时候丢掉比这更早的事件
const MAX_READ_BYTES = 2 * MAX_EVENTS_BYTES + 4096;

export const CMDS = ['open', 'step', 'close', 'login', 'run', 'save-case', 'status', 'doctor', 'rule', 'start', 'mcp', 'insights', 'help', 'other'] as const;
export const EXITS = [0, 1, 2, 10, 11, 20, 21, 22] as const;
export const CLOSED_BY = ['agent', 'idle-timeout', 'kernel-shutdown', 'browser-gone', 'page-gone'] as const;
// 用法错误的类别：由校验消息按固定正则映射而来（usageSlug），原消息和键名一律丢弃。busy 不看消息，只看错误码（slugFor）。
// 类别名是固定的词，不含消息里的任何值；kernel.log 的行和事件文件都用它。
export const USAGE_SLUGS = [
  'unexpected-key', 'out-of-range', 'ops-size', 'bad-format', 'bad-json', 'unknown-command', 'bad-cli-args', 'bad-out-path', 'session-state',
  'declaration', 'record-option', 'profile-group', 'rules-file', 'bad-record', 'busy', 'other',
] as const;
export type UsageSlug = (typeof USAGE_SLUGS)[number];

const USAGE_PATTERNS: readonly [RegExp, UsageSlug][] = [
  [/unexpected key/, 'unexpected-key'],
  // M4 的消息：放行声明（预检拒绝、open --allow 用错、条数、operation 写法）、--record 用错、profile 和组、规则文件有错、result 读记录出错。
  [/没有可放行的写|--allow 只用在|allow must have|\.operation must match/, 'declaration'],
  [/--record 只用在|--record 不能和/, 'record-option'],
  [/profile must be|没有这个组|槽只能用在|这个域名属于组/, 'profile-group'],
  [/规则文件有错/, 'rules-file'],
  [/记录不是普通文件|记录太大|记录目录不对|记录里的会话 id|这份记录不能导出/, 'bad-record'],
  [/ops must be an array of|at most \d+ (items|bytes)|最多 \d+ 字节|array of at most/, 'ops-size'],
  [/must be between|characters long|must be smaller|must be at least|at least 500/, 'out-of-range'],
  [/invalid format|must be an? |must be true or false|must be one of|plain object|exactly one of|not allowed when|only allowed when|cannot be used together|finite number|is required when/, 'bad-format'],
  [/JSON/, 'bad-json'],
  [/没有这个命令|没有这个子命令|缺少命令|缺少子命令/, 'unknown-command'],
  [/有不认识的选项|有选项缺少值|参数不对|需要 \d+ 个参数|缺少 --|要和 --verdict 一起用|--viewport 要写成/, 'bad-cli-args'],
  [/--out/, 'bad-out-path'],
  [/会话要先 close|会话 id 的格式不对|没有这个会话的记录/, 'session-state'],
];

export function usageSlug(message: string): UsageSlug {
  for (const [re, slug] of USAGE_PATTERNS) if (re.test(message)) return slug;
  return 'other';
}

// 一次失败的类别：用法错误（usage）按消息映射；busy 的消息各不相同（会话正忙、trace 独占、录制批准被占用……），一律归 busy；别的错误码没有类别。
export function slugFor(code: ErrorCode, message: string): UsageSlug | null {
  if (code === 'busy') return 'busy';
  return code === 'usage' ? usageSlug(message) : null;
}

type FieldSpec =
  | { kind: 'int'; min: number; max: number; optional?: true }
  | { kind: 'enum'; values: readonly (string | number)[]; optional?: true }
  | { kind: 'pattern'; re: RegExp; optional?: true }
  | { kind: 'enums'; values: readonly string[]; max: number; optional?: true };

const SESSION_ID = /^s-[0-9a-f]{6}$/;
const COUNT: FieldSpec = { kind: 'int', min: 0, max: 1_000_000 };

export const EVENT_SPECS = {
  cmd: {
    cmd: { kind: 'enum', values: CMDS }, exit: { kind: 'enum', values: EXITS },
    code: { kind: 'enum', values: ERROR_CODES, optional: true }, dur_ms: { kind: 'int', min: 0, max: 86_400_000 },
    session: { kind: 'pattern', re: SESSION_ID, optional: true }, usage_slug: { kind: 'enum', values: USAGE_SLUGS, optional: true },
  },
  session: {
    session: { kind: 'pattern', re: SESSION_ID }, closed_by: { kind: 'enum', values: CLOSED_BY },
    ops: COUNT, failed: COUNT, not_run: COUNT, evals: COUNT, blocked: COUNT, blocked_pq: COUNT, wait_timeouts: COUNT, goto_failed: COUNT,
    wall_s: { kind: 'int', min: 0, max: 31_536_000 }, rules: { kind: 'enums', values: RULE_IDS, max: 32 },
  },
} as const satisfies Record<string, Record<string, FieldSpec>>;

export type EventKind = keyof typeof EVENT_SPECS;
export type FieldValue = string | number | readonly string[];
export type InsightEvent = { v: 1; kind: EventKind; t: string } & Record<string, FieldValue>;

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function fieldOk(spec: FieldSpec, v: unknown): v is FieldValue {
  switch (spec.kind) {
    case 'int': return typeof v === 'number' && Number.isSafeInteger(v) && v >= spec.min && v <= spec.max;
    case 'enum': return (typeof v === 'string' || typeof v === 'number') && spec.values.includes(v);
    case 'pattern': return typeof v === 'string' && v.length <= 64 && spec.re.test(v);
    case 'enums': return Array.isArray(v) && v.length <= spec.max && v.every((x) => typeof x === 'string' && spec.values.includes(x));
  }
}

// 按白名单校验一份字段表：只认字段表里的键，必填都在，每个值过自己的类型；有一处不符返回 null。
function checked(kind: EventKind, fields: Record<string, unknown>): Record<string, FieldValue> | null {
  const spec: Record<string, FieldSpec> = EVENT_SPECS[kind];
  for (const key of Object.keys(fields)) if (!Object.hasOwn(spec, key)) return null;
  const out: Record<string, FieldValue> = {};
  for (const [key, s] of Object.entries(spec)) {
    const v = fields[key];
    if (v === undefined) {
      if (s.optional === true) continue;
      return null;
    }
    if (!fieldOk(s, v)) return null;
    out[key] = v;
  }
  return out;
}

export function makeEvent(kind: EventKind, fields: Record<string, unknown>, now: Date): InsightEvent | null {
  try {
    if (!Object.hasOwn(EVENT_SPECS, kind)) return null;
    const body = checked(kind, fields);
    if (body === null || Number.isNaN(now.getTime())) return null;
    return { v: 1, kind, t: now.toISOString(), ...body };
  } catch {
    return null;
  }
}

// 读回来的行再过一遍同一张白名单（文件可能被人改过）：不合格的行直接丢。
export function parseEvent(line: string): InsightEvent | null {
  try {
    const o = JSON.parse(line) as unknown;
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return null;
    const { v, kind, t, ...rest } = o as Record<string, unknown>;
    if (v !== 1 || typeof kind !== 'string' || !Object.hasOwn(EVENT_SPECS, kind) || typeof t !== 'string' || !TIME.test(t)) return null;
    const body = checked(kind as EventKind, rest);
    return body === null ? null : { v: 1, kind: kind as EventKind, t, ...body };
  } catch {
    return null;
  }
}

// 一场会话的事件字段：从已脱敏的 RunResult 里只取计数和枚举。
export function sessionFields(r: RunResult, insights: readonly Insight[]): Record<string, unknown> {
  const f = factsOf(r);
  return {
    session: r.session, closed_by: r.closedBy, ops: f.executed, failed: f.failed, not_run: f.notRun, evals: f.evalCount,
    blocked: f.blockedTotal, blocked_pq: f.persistedBlocked, wait_timeouts: f.waitFailed + f.idleFailed, goto_failed: f.gotoFailed,
    wall_s: Math.max(0, Math.round((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000)), rules: insights.map((i) => i.id),
  };
}

// ---- 存储 ----

// 读和清用的事件目录：在状态目录之内（resolveInside），并且必须是真目录；符号链接（含悬空的）、普通文件、不存在都返回 null。
function existingDir(home: Home): string | null {
  try {
    const dir = resolveInside(home.root, EVENTS_DIR);
    return lstatSync(dir).isDirectory() ? dir : null;   // lstat 不跟链接：符号链接不是目录
  } catch {
    return null;
  }
}

// 追加一条事件（一行 JSON）。目录 0700、文件 0600、O_NOFOLLOW；满 1 MB 先滚成 .1。写不成静默返回 false，绝不抛。
export function appendEvent(home: Home, event: InsightEvent | null): boolean {
  if (event === null) return false;
  try {
    if (!lstatSync(home.root).isDirectory()) return false;   // 状态目录本来就没有：不为了记事件去建它
    const dir = resolveInside(home.root, EVENTS_DIR);
    ensurePrivateDir(dir);   // 已存在的必须是真目录（符号链接直接拒绝）、归当前用户、0700
    const file = resolveInside(dir, EVENTS_FILE);
    try {
      const st = lstatSync(file);
      if (st.isFile() && st.size >= MAX_EVENTS_BYTES) renameSync(file, resolveInside(dir, EVENTS_ROLLED));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    // O_NONBLOCK：被换成 FIFO 时 open 不会永久阻塞（没读端得 ENXIO）；有读端时 open 会成功，靠 isFile() 拒掉，什么都不写。
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      if (!fstatSync(fd).isFile()) return false;
      fchmodSync(fd, 0o600);
      writeSync(fd, `${JSON.stringify(event)}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function readCapped(dir: string, name: string): string {
  let fd: number;
  try {
    // O_NONBLOCK：被换成 FIFO 时 open 不会永久阻塞；随后的 isFile() 把它拒掉。
    fd = openSync(resolveInside(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return '';
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_READ_BYTES) return '';
    return readFileSync(fd, 'utf8');
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

// 读全部事件（先 .1 后当前，按时间顺序）：丢掉解析不了、不过白名单、早于 90 天的行；读不了返回空。
export function readEvents(home: Home, now: Date): InsightEvent[] {
  const cutoff = now.getTime() - MAX_AGE_MS;
  const out: InsightEvent[] = [];
  const dir = existingDir(home);
  if (dir === null) return out;
  for (const name of [EVENTS_ROLLED, EVENTS_FILE]) {
    for (const line of readCapped(dir, name).split('\n')) {
      if (line === '') continue;
      const e = parseEvent(line);
      if (e !== null && Date.parse(e.t) >= cutoff) out.push(e);
    }
  }
  return out;
}

// 删掉事件文件（当前的和滚出来的）。返回删掉了几个文件；出错的那个不算。
export function clearEvents(home: Home): number {
  let n = 0;
  const dir = existingDir(home);
  if (dir === null) return 0;
  for (const name of [EVENTS_FILE, EVENTS_ROLLED]) {
    try {
      const path = join(dir, name);   // dir 已验过是真目录、name 是常量；rmSync 不跟最后一段的符号链接，只删链接本身（resolveInside 会把它当越界拒绝）
      lstatSync(path);
      rmSync(path, { force: true });
      n++;
    } catch {
      // 不存在或删不掉：跳过
    }
  }
  return n;
}
