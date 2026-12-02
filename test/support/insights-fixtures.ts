import assert from 'node:assert/strict';
import { aggregateInsights } from '../../src/insights/aggregate.ts';
import { RULES } from '../../src/insights/analyze.ts';
import type { Facts } from '../../src/insights/analyze.ts';
import { makeEvent, USAGE_SLUGS } from '../../src/insights/events.ts';
import type { InsightEvent } from '../../src/insights/events.ts';
import type { Insight } from '../../src/insights/types.ts';

export const NOW = new Date('2026-12-02T10:00:00.000Z');
export const validSession = {
  session: 's-a41f00', closed_by: 'agent', ops: 12, failed: 2, not_run: 3, evals: 1, blocked: 4, blocked_pq: 1, wait_timeouts: 0, goto_failed: 1, wall_s: 90, rules: ['goto-failed'],
};

// 一份让会话级规则表里每一条都命中的事实（阈值都超过）。规则表加了新规则而它不命中，下面的「每条都命中」会失败，提醒来补这里。
export function worstFacts(): Facts {
  return {
    executed: 20, failed: 14, notRun: 5, totalMs: 40_000, failedMs: 20_000, evalCount: 10, sleepMs: 12_000, waitFailed: 3, idleFailed: 3, gotoFailed: 3,
    failedByOp: { click: 4, goto: 3, wait: 3 }, cascadeOp: 'goto', repeat: { period: 2, reps: 4 },
    blockedTotal: 6, persistedBlocked: 2,
    otherBlocked: [{ host: 'api.example.org', reason: 'method', count: 4 }], persistedRows: [{ host: 'api.example.org', reason: 'persisted-query', count: 2 }],
    declarations: 1, declaredAllowed: 0, truncated: 5, closedBy: 'idle-timeout', conflicts: ['mismatch'],
  };
}

// 聚合规则表里每一条都命中的一组事件。
export function worstEvents(): InsightEvent[] {
  const evs: (InsightEvent | null)[] = [];
  for (const slug of USAGE_SLUGS) for (let i = 0; i < 3; i++) evs.push(makeEvent('cmd', { cmd: 'step', exit: 2, code: 'usage', dur_ms: 1, usage_slug: slug }, NOW));
  for (const [exit, n] of [[20, 2], [21, 3], [22, 2]] as const) for (let i = 0; i < n; i++) evs.push(makeEvent('cmd', { cmd: 'open', exit, dur_ms: 1 }, NOW));
  for (let i = 0; i < 2; i++) evs.push(makeEvent('session', { ...validSession, ops: 10, evals: 5, blocked_pq: 1 }, NOW));
  return evs.filter((e): e is InsightEvent => e !== null);
}

// 把每条会话级规则在「最坏事实」下的输出，和每个用法类别各自触发的聚合建议，都收集起来。
export function allAdvice(): Insight[] {
  const out: Insight[] = [];
  for (const rule of RULES) {
    const hit = rule.when(worstFacts());
    assert.notEqual(hit, null, `rule ${rule.id} does not fire on the worst-case facts: extend worstFacts()`);
    out.push({ id: rule.id, audience: rule.audience, impact: hit!.impact, evidence: hit!.evidence, text: hit!.text, doc: rule.doc });
  }
  for (const slug of USAGE_SLUGS) {
    const only = worstEvents().filter((e) => e.kind !== 'cmd' || e.usage_slug === slug || e.usage_slug === undefined);
    out.push(...aggregateInsights(only).filter((i) => i.id === 'usage-repeat'));
  }
  out.push(...aggregateInsights(worstEvents()));
  return out;
}

