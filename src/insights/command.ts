import { findRun } from '../cases/find-run.ts';
import type { RunResult } from '../report/result.ts';
import { E2kError } from '../shared/errors.ts';
import type { ErrorCode } from '../shared/errors.ts';
import type { Home } from '../shared/paths.ts';
import { SESSION_ID } from '../shared/protocol.ts';
import { aggregateInsights } from './aggregate.ts';
import { computeInsights } from './analyze.ts';
import { appendEvent, clearEvents, makeEvent, readEvents, slugFor } from './events.ts';
import type { Audience, Insight } from './types.ts';
import { insightsEnabled } from './types.ts';

// `e2k insights`：只读（除 --clear），读 result.json 与事件文件，不需要内核在跑，不联网。

export const DEFAULT_LAST = 200;
export const MAX_LAST = 2000;

export interface InsightsRequest { session?: string; last?: number; audience?: Audience; clear?: boolean }
export interface InsightsResult {
  enabled: boolean;
  source: 'session' | 'recent' | 'off' | 'cleared';
  session: string | null;
  events: number;            // recent：分析了多少条事件
  cleared: number | null;    // --clear：删掉了几个文件
  insights: Insight[];
}

function usage(message: string): E2kError {
  return new E2kError('usage', message);
}

export function runInsights(home: Home, env: NodeJS.ProcessEnv, req: InsightsRequest, now: Date): InsightsResult {
  const base = { enabled: insightsEnabled(env), session: null, events: 0, cleared: null, insights: [] };
  if (req.clear === true) {
    if (req.session !== undefined || req.last !== undefined || req.audience !== undefined) throw usage('--clear 不能和别的选项一起用');
    return { ...base, source: 'cleared', cleared: clearEvents(home) };
  }
  if (req.last !== undefined && (!Number.isSafeInteger(req.last) || req.last < 1 || req.last > MAX_LAST)) throw usage(`--last 要是 1 到 ${MAX_LAST} 的整数`);
  if (req.session !== undefined && req.last !== undefined) throw usage('--session 和 --last 不能一起用');
  if (!base.enabled) return { ...base, source: 'off' };
  const keep = (list: Insight[]): Insight[] => (req.audience === undefined ? list : list.filter((i) => i.audience === req.audience));
  if (req.session !== undefined) {
    const { result } = findRun(home, req.session);
    return { ...base, source: 'session', session: req.session, insights: keep(computeInsights(result as unknown as RunResult)) };
  }
  const all = readEvents(home, now);
  const events = all.slice(-(req.last ?? DEFAULT_LAST));
  return { ...base, source: 'recent', events: events.length, insights: keep(aggregateInsights(events)) };
}

export function validAudience(v: string): Audience {
  if (v !== 'agent' && v !== 'maintainer') throw usage('--for 只能是 agent 或 maintainer');
  return v;
}

// CLI 一次命令结束时记一条事件（命令名、退出码、错误码、耗时、会话 id、用法错误的类别）。关闭时什么都不做；写不成静默；绝不抛。
export interface CmdInfo { cmd: string; exit: number; code: ErrorCode | null; durMs: number; session: string | null; usageMessage: string | null }

export function recordCommand(home: Home, env: NodeJS.ProcessEnv, info: CmdInfo, now: Date): void {
  try {
    if (!insightsEnabled(env)) return;
    const fields: Record<string, unknown> = { cmd: info.cmd, exit: info.exit, dur_ms: Math.max(0, Math.round(info.durMs)) };
    if (info.code !== null) fields.code = info.code;
    if (info.session !== null && SESSION_ID.test(info.session)) fields.session = info.session;
    const slug = info.code !== null && info.usageMessage !== null ? slugFor(info.code, info.usageMessage) : null;
    if (slug !== null) fields.usage_slug = slug;
    appendEvent(home, makeEvent('cmd', fields, now));
  } catch {
    // 吞掉：事件只是展示用的
  }
}
