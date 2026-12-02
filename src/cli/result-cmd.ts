import { basename } from 'node:path';
import { findRun } from '../cases/find-run.ts';
import type { Home } from '../shared/paths.ts';
import { isObject } from '../shared/validate.ts';

// `e2k result <会话 id> [--brief]`（R22）：在客户端读已 close 的会话的 result.json，不需要内核。
// 找法同 save-case：findRun 严格校验会话 id、在状态目录里按 resolveInside 找、打开时 O_NOFOLLOW、取目录名最新的一场；报错不回显任何给定的值。

// 读会话 id 对应的 result.json。不叫 readResult：find-run.ts 已经导出了同名的 readResult(dir)。
export function readSessionResult(home: Home, sessionId: string): { dir: string; result: Record<string, unknown> } {
  return findRun(home, sessionId);
}

function arrayOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

// 简报：只留结论、统计、没做成的操作（执行失败和未执行）、被拦下的写的汇总、模式时间线和结论与记录的矛盾，
// 再带上 run 目录名和 startedAt（会话 id 会撞号，让人看得出拿到的是哪一场）。字段都取自已脱敏的 result.json；老记录缺的字段给空值，键集不变。
export function briefOf(r: Record<string, unknown>, runDir: string): Record<string, unknown> {
  const writes = isObject(r.writes) ? r.writes : {};
  return {
    runDir,
    startedAt: typeof r.startedAt === 'string' ? r.startedAt : null,
    verdict: r.verdict ?? null,
    tallies: r.tallies ?? null,
    actions: arrayOf(r.actions).filter((a) => isObject(a) && (a.outcome === 'failed' || a.outcome === 'not-run')),
    writes: { blockedSummary: arrayOf(writes.blockedSummary) },
    modes: arrayOf(r.modes),
    conflicts: arrayOf(r.conflicts),
  };
}

// result 命令的结果：简报，或整份 result.json 加上 runDir。dir 来自 findRun，只取目录名。
export function sessionResult(home: Home, sessionId: string, brief: boolean): Record<string, unknown> {
  const { dir, result } = readSessionResult(home, sessionId);
  const runDir = basename(dir);
  return brief ? briefOf(result, runDir) : { ...result, runDir };
}
