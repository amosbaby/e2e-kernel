import type { RunResult } from '../report/result.ts';
import type { Audience, Insight } from './types.ts';

// 会话级分析：一份 RunResult → 一组建议。纯函数加一张固定的规则表，没有阈值学习，不调模型，不读任何文件。
// 建议文案受约束（有测试守门）：不建议绕过任何限制（不用 eval 绕、不换主机或会话、不自己改 rules.json、不替人点批准）；
// 涉及放行和规则的一律写成「请人决定」；每条都带文档锚点。夹具和文案里不放真实主机名。

export const DOC_GUIDE = 'docs/agent-guide.md';
export const DOC_REF = 'docs/reference.md';

// 规则的阈值（都是整数或比例，写死在这里，测试按它们的边界测）。
export const EVAL_SHARE_MIN = 0.25;        // eval 占比超过这个才提示
export const EVAL_MIN_ACTIONS = 8;         // 执行的操作太少时占比没有意义
export const SLEEP_SHARE_MIN = 0.25;       // 固定睡眠（wait.ms）占执行时间的比例超过这个才提示
export const SLEEP_MIN_MS = 5000;          // 固定睡眠合计不到这么久不提示
export const IDLE_TIMEOUTS_MIN = 2;        // wait idle 超时至少几次
export const NOT_RUN_MIN = 3;              // 一次失败连累至少几个操作没执行
export const REPEAT_MIN_REPS = 3;          // 同一段操作名序列连续重复至少几次
export const REPEAT_MIN_SPAN = 6;          // 并且重复部分至少这么多个操作
export const REPEAT_MAX_PERIOD = 6;        // 重复段最长几个操作
export const SAME_FAILED_MIN = 3;          // 同一种操作失败至少几次算反复重试
export const MAX_ANALYZED_ACTIONS = 5000;  // 超长会话只分析前这么多个操作，限制耗时
export const TOP_BLOCKED_SHOWN = 3;

interface BlockedRow { host: string; reason: string; count: number }

export interface Facts {
  executed: number; failed: number; notRun: number; totalMs: number; failedMs: number;
  evalCount: number; sleepMs: number;
  waitFailed: number; idleFailed: number; gotoFailed: number;
  failedByOp: Record<string, number>;
  cascadeOp: string | null;          // 第一个「后面跟着未执行操作」的失败操作的名字
  repeat: { period: number; reps: number } | null;
  blockedTotal: number; persistedBlocked: number; otherBlocked: BlockedRow[]; persistedRows: BlockedRow[];
  declarations: number; declaredAllowed: number;
  truncated: number; closedBy: string; conflicts: string[];
}

interface Rule {
  id: string; audience: Audience; weight: number; doc: string;
  // 命中返回证据、影响大小和文案，不命中返回 null。
  when(f: Facts): { evidence: Record<string, number | string>; impact: number; text: string } | null;
}

function longestRepeat(names: readonly string[]): { period: number; reps: number } | null {
  let best: { period: number; reps: number } | null = null;
  for (let p = 1; p <= REPEAT_MAX_PERIOD; p++) {
    for (let i = 0; i + p * REPEAT_MIN_REPS <= names.length; i++) {
      let reps = 1;
      while (i + (reps + 1) * p <= names.length && Array.from({ length: p }, (_, k) => names[i + k] === names[i + reps * p + k]).every(Boolean)) reps++;
      if (reps >= REPEAT_MIN_REPS && reps * p >= REPEAT_MIN_SPAN) {
        if (best === null || reps * p > best.reps * best.period) best = { period: p, reps };
        i += reps * p - 1;   // 这一段已经算过，从它后面接着找
      }
    }
  }
  return best;
}

const byCountThenName = (a: BlockedRow, b: BlockedRow): number => b.count - a.count || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0) || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0);

function mergeRows(rows: readonly BlockedRow[]): BlockedRow[] {
  const m = new Map<string, BlockedRow>();
  for (const r of rows) {
    const k = JSON.stringify([r.host, r.reason]);
    const cur = m.get(k);
    if (cur === undefined) m.set(k, { ...r }); else cur.count += r.count;
  }
  return [...m.values()].sort(byCountThenName);
}

export function factsOf(r: RunResult): Facts {
  const actions = r.actions.slice(0, MAX_ANALYZED_ACTIONS);
  const ran = actions.filter((a) => a.outcome !== 'not-run');
  const failedByOp: Record<string, number> = {};
  let failed = 0; let failedMs = 0; let evalCount = 0; let sleepMs = 0; let waitFailed = 0; let idleFailed = 0; let gotoFailed = 0;
  for (const a of ran) {
    if (a.op.op === 'eval') evalCount++;
    if (a.op.op === 'wait' && 'ms' in a.op.for && a.outcome !== 'failed') sleepMs += a.ms;
    if (a.outcome !== 'failed') continue;
    failed++; failedMs += a.ms;
    failedByOp[a.op.op] = (failedByOp[a.op.op] ?? 0) + 1;
    if (a.op.op === 'goto') gotoFailed++;
    if (a.op.op === 'wait') {
      if ('idle' in a.op.for) idleFailed++;
      else if (!('ms' in a.op.for)) waitFailed++;
    }
  }
  let cascadeOp: string | null = null;
  for (let i = 0; i + 1 < actions.length && cascadeOp === null; i++) {
    if (actions[i]!.outcome === 'failed' && actions[i + 1]!.outcome === 'not-run') cascadeOp = actions[i]!.op.op;
  }
  const rows: BlockedRow[] = r.writes.blockedSummary.map((b) => ({ host: b.host, reason: b.reason, count: b.count }));
  const persistedRows = mergeRows(rows.filter((b) => b.reason === 'persisted-query'));
  const otherBlocked = mergeRows(rows.filter((b) => b.reason !== 'persisted-query'));
  const all = [...r.writes.allowed, ...r.writes.blocked];
  return {
    executed: ran.length, failed, notRun: r.tallies.notRun, totalMs: ran.reduce((n, a) => n + a.ms, 0), failedMs,
    evalCount, sleepMs, waitFailed, idleFailed, gotoFailed, failedByOp, cascadeOp,
    repeat: longestRepeat(ran.map((a) => a.op.op)),
    blockedTotal: rows.reduce((n, b) => n + b.count, 0), persistedBlocked: persistedRows.reduce((n, b) => n + b.count, 0), otherBlocked, persistedRows,
    declarations: r.declarations.length, declaredAllowed: all.filter((w) => w.allowedBy === 'declared').length,
    truncated: (r.writes.truncated?.allowed ?? 0) + (r.writes.truncated?.blocked ?? 0), closedBy: r.closedBy, conflicts: [...r.conflicts],
  };
}

const sec = (ms: number): number => Math.round(ms / 100) / 10;
const pct = (a: number, b: number): number => (b === 0 ? 0 : Math.round((a / b) * 100));
const rowsText = (rows: readonly BlockedRow[]): string => rows.slice(0, TOP_BLOCKED_SHOWN).map((b) => `${b.host} ${b.reason}×${b.count}`).join('；');

export const RULES: readonly Rule[] = [
  {
    id: 'blocked-persisted-query', audience: 'agent', weight: 5, doc: `${DOC_REF}#Allowing writes on read-only hosts`,
    when: (f) => f.persistedBlocked === 0 ? null : {
      evidence: { persisted: f.persistedBlocked, blocked: f.blockedTotal }, impact: f.persistedBlocked,
      text: `只带哈希的 GraphQL 持久化查询被拦了 ${f.persistedBlocked} 条（${rowsText(f.persistedRows)}）：只读下页面的数据可能没加载出来，白屏或骨架屏不一定是页面坏了；`
        + '`--allow` 对它无效，不要为它申请；要放行得由人把哈希加进 rules.json 的 persistedQueries；只读从哪来要分清：是你自己给 open 加了 --readonly 的，去掉它重开；来自 rules.json 或人登录时的选择的，重开仍只读，请人决定改规则',
    },
  },
  {
    id: 'declaration-unused', audience: 'agent', weight: 5, doc: `${DOC_REF}#Allowing writes on read-only hosts`,
    when: (f) => f.declarations > 0 && f.persistedBlocked > 0 && f.declaredAllowed === 0 ? {
      evidence: { declarations: f.declarations, persisted: f.persistedBlocked }, impact: f.persistedBlocked,
      text: `提过 ${f.declarations} 条放行声明，却没有一个写因它放行，持久化查询仍在被拦：声明多半没起作用，白占了人的一次批准；先看被拦的原因再决定要不要再申请`,
    } : null,
  },
  {
    id: 'blocked-writes', audience: 'agent', weight: 4, doc: `${DOC_REF}#Read-only mode`,
    when: (f) => {
      const n = f.otherBlocked.reduce((s, b) => s + b.count, 0);
      return n === 0 ? null : {
        evidence: { blocked: n, groups: f.otherBlocked.length }, impact: n,
        text: `有 ${n} 条写被拦下（主机×原因，前 ${TOP_BLOCKED_SHOWN} 项：${rowsText(f.otherBlocked)}）：页面行为可能因此不完整；结论里写明，需要放行请人决定`,
      };
    },
  },
  {
    id: 'wait-timeout', audience: 'agent', weight: 3, doc: `${DOC_GUIDE}#每个 op 的字段`,
    when: (f) => f.waitFailed === 0 ? null : {
      evidence: { count: f.waitFailed }, impact: f.waitFailed * 10,
      text: `等待条件（text、target、urlContains）超时 ${f.waitFailed} 次：先 snapshot 或 text 看页面现在是什么样，再决定等什么；wait text 只看主 frame，跨域 iframe 里的内容看不到`,
    },
  },
  {
    id: 'wait-idle-timeout', audience: 'agent', weight: 3, doc: `${DOC_GUIDE}#每个 op 的字段`,
    when: (f) => f.idleFailed < IDLE_TIMEOUTS_MIN ? null : {
      evidence: { count: f.idleFailed }, impact: f.idleFailed * 20,
      text: `wait idle 超时 ${f.idleFailed} 次：页面多半有一直挂着的请求（客服、分析类脚本）；改用 wait text 或 wait target`,
    },
  },
  {
    id: 'goto-failed', audience: 'agent', weight: 3, doc: `${DOC_GUIDE}#每个 op 的字段`,
    when: (f) => f.gotoFailed === 0 ? null : {
      evidence: { count: f.gotoFailed }, impact: f.gotoFailed * 30,
      text: `goto 失败 ${f.gotoFailed} 次（多半是慢环境里 load 迟迟不来）：页面常已加载，先 snapshot 或 text 确认再继续；每次试验单独一个 step`,
    },
  },
  {
    id: 'action-failed', audience: 'agent', weight: 2, doc: `${DOC_GUIDE}#退出码`,
    when: (f) => {
      const rest = f.failed - f.gotoFailed - f.waitFailed - f.idleFailed;
      if (rest < 2) return null;
      const top = Object.entries(f.failedByOp).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([op, n]) => `${op}×${n}`).join('、');
      return { evidence: { failed: f.failed, failedMs: Math.round(f.failedMs / 1000) }, impact: Math.round(f.failedMs / 1000), text: `${f.failed} 个操作失败，占执行时间 ${pct(f.failedMs, f.totalMs)}%（${top}）：先读失败的诊断提示，再决定重试还是改写法` };
    },
  },
  {
    id: 'not-run-cascade', audience: 'agent', weight: 3, doc: `${DOC_GUIDE}#最小流程：open、step、close`,
    when: (f) => f.notRun < NOT_RUN_MIN ? null : {
      evidence: { notRun: f.notRun }, impact: f.notRun,
      text: `一次失败（${f.cascadeOp ?? '未知操作'}）让后面 ${f.notRun} 个操作没执行：批次越大代价越大，每次试验一个 step；确需继续时用 --keep-going`,
    },
  },
  {
    id: 'repeat-pattern', audience: 'agent', weight: 2, doc: `${DOC_GUIDE}#存成用例和重跑`,
    when: (f) => f.repeat === null ? null : {
      evidence: { period: f.repeat.period, reps: f.repeat.reps }, impact: f.repeat.period * f.repeat.reps,
      text: `操作序列连续重复了 ${f.repeat.reps} 次（每段 ${f.repeat.period} 个操作）：疑似循环；拆成独立的 step，或把流程存成用例再重跑`,
    },
  },
  {
    id: 'repeat-failed', audience: 'agent', weight: 2, doc: `${DOC_GUIDE}#退出码`,
    when: (f) => {
      const [op, n] = Object.entries(f.failedByOp).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? ['', 0];
      return n < SAME_FAILED_MIN ? null : { evidence: { op, count: n }, impact: n * 5, text: `${op} 失败了 ${n} 次：同一种失败反复重试没有新信息；换个办法，或停下来告诉人` };
    },
  },
  {
    id: 'eval-heavy', audience: 'maintainer', weight: 2, doc: `${DOC_GUIDE}#每个 op 的字段`,
    when: (f) => f.executed < EVAL_MIN_ACTIONS || f.evalCount / f.executed <= EVAL_SHARE_MIN ? null : {
      evidence: { eval: f.evalCount, executed: f.executed, percent: pct(f.evalCount, f.executed) }, impact: f.evalCount,
      text: `eval 占了 ${pct(f.evalCount, f.executed)}%（${f.evalCount}/${f.executed}）：eval 的源码会被脱敏、不可复现、也存不成用例；先看有没有内置的 op 能做同样的事，用了的要在 --not-done 里写明「用 eval 测得，不可复现」`,
    },
  },
  {
    id: 'fixed-sleep-heavy', audience: 'agent', weight: 1, doc: `${DOC_GUIDE}#每个 op 的字段`,
    when: (f) => f.sleepMs < SLEEP_MIN_MS || f.sleepMs / f.totalMs <= SLEEP_SHARE_MIN ? null : {
      evidence: { sleepSec: Math.round(f.sleepMs / 1000), percent: pct(f.sleepMs, f.totalMs) }, impact: Math.round(f.sleepMs / 1000),
      text: `固定睡眠（wait ms）合计 ${sec(f.sleepMs)} 秒，占执行时间 ${pct(f.sleepMs, f.totalMs)}%：改用条件等待（wait text、target、urlContains）`,
    },
  },
  {
    id: 'writes-truncated', audience: 'agent', weight: 1, doc: `${DOC_REF}#Reports`,
    when: (f) => f.truncated === 0 ? null : {
      evidence: { truncated: f.truncated }, impact: f.truncated,
      text: `写请求记录超过上限，${f.truncated} 条被省掉（汇总仍按全量算）：GraphQL 的细节可能不全，别只凭记录里的逐条列表下结论`,
    },
  },
  {
    id: 'closed-by-system', audience: 'agent', weight: 1, doc: `${DOC_GUIDE}#close：结论和发现`,
    when: (f) => f.closedBy === 'agent' ? null : {
      evidence: { closedBy: f.closedBy }, impact: 1,
      text: '会话不是由 close 收尾的（空闲超时、内核停止、浏览器或页面没了）：报告里没有结论；用完请自己 close',
    },
  },
  {
    id: 'verdict-conflict', audience: 'agent', weight: 2, doc: `${DOC_GUIDE}#close：结论和发现`,
    when: (f) => f.conflicts.length === 0 ? null : {
      evidence: { reasons: f.conflicts.length }, impact: f.conflicts.length * 5,
      text: `结论和记录不一致（${f.conflicts.length} 项）：如实写 --not-done 和 --findings，该 undetermined 就写 undetermined`,
    },
  },
];

export const RULE_IDS: readonly string[] = RULES.map((r) => r.id);

// 命中的建议，按权重降序、影响降序、id 升序，排序稳定。单条规则抛错只跳过那一条（不影响别的，也不影响调用方）。
export function computeInsights(r: RunResult): Insight[] {
  let facts: Facts;
  try {
    facts = factsOf(r);
  } catch {
    return [];
  }
  const hits: { w: number; i: Insight }[] = [];
  for (const rule of RULES) {
    try {
      const h = rule.when(facts);
      if (h !== null) hits.push({ w: rule.weight, i: { id: rule.id, audience: rule.audience, impact: h.impact, evidence: h.evidence, text: h.text, doc: rule.doc } });
    } catch {
      // 一条规则出错：跳过
    }
  }
  return hits.sort((a, b) => b.w - a.w || b.i.impact - a.i.impact || (a.i.id < b.i.id ? -1 : 1)).map((h) => h.i);
}
