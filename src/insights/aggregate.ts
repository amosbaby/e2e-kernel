import { DOC_GUIDE, DOC_REF } from './analyze.ts';
import type { InsightEvent, UsageSlug } from './events.ts';
import type { Insight } from './types.ts';

// 跨会话分析：一组事件 → 一组建议。同样是纯函数加固定规则表；事件里只有计数和枚举，所以建议里也没有主机、地址和页面内容。
// 文案约束同 analyze.ts：不建议绕过限制，涉及放行和规则的写成「请人决定」。

export const USAGE_REPEAT_MIN = 3;
export const LOGIN_WALL_MIN = 2;
export const APPROVAL_WAIT_MIN = 3;
export const NEEDS_HUMAN_MIN = 2;
export const PERSISTED_SESSIONS_MIN = 2;
export const EVAL_SESSIONS_MIN = 2;
export const EVAL_SHARE_MIN = 0.25;

const SLUG_TEXT: Record<UsageSlug, string> = {
  'unexpected-key': '给了不认识的键（先对照文档里的字段表；键在文档里却被报不认识，多半是内核比 CLI 旧，请人重启内核）',
  'out-of-range': '数值或长度越界',
  'ops-size': 'ops 数量或 JSON 体积超限',
  'bad-format': '格式或取值不对',
  'bad-json': 'JSON 不合法',
  'unknown-command': '命令或子命令不存在',
  'bad-cli-args': '命令行参数不对',
  'bad-out-path': '--out 路径不合格',
  'session-state': '会话 id 不对或会话还没 close',
  declaration: '放行声明用得不对（这个地址上被拦的写不是它能放行的、open 和 step 各自的 --allow 用错了，或条数超限；放行的事请人决定）',
  'record-option': '--record 用错了（只能用在默认模式的域名上，也不能和借用含不允许域名的组一起用）',
  'profile-group': '--profile 写法或所属的组不对（组和槽的写法见文档；槽只能用在本组的域名上）',
  'rules-file': 'rules.json 有错，修好之前不能 open（e2k rule list 能看错误；修的事请人做）',
  'bad-record': '读已 close 会话的记录出错（记录目录或文件不对，e2k result 和 save-case 都读它）',
  busy: '撞到「正忙」（同一会话还在跑上一条、profile 的浏览器被录制会话独占，或同一条录制请求正被另一个 open 占着）：等前一个结束再发',
  other: '其他用法错误',
};

const num = (e: InsightEvent, k: string): number => {
  const v = e[k];
  return typeof v === 'number' ? v : 0;
};

export function aggregateInsights(events: readonly InsightEvent[]): Insight[] {
  const out: Insight[] = [];
  const cmds = events.filter((e) => e.kind === 'cmd');
  const sessions = events.filter((e) => e.kind === 'session');

  // 同一类用法错误反复出现：取出现最多的那一类。
  const slugs = new Map<string, number>();
  for (const e of cmds) if (typeof e.usage_slug === 'string') slugs.set(e.usage_slug, (slugs.get(e.usage_slug) ?? 0) + 1);
  const [slug, slugN] = [...slugs.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? ['', 0];
  if (slugN >= USAGE_REPEAT_MIN) {
    out.push({
      id: 'usage-repeat', audience: 'agent', impact: slugN, evidence: { slug, count: slugN }, doc: `${DOC_GUIDE}#退出码`,
      text: `同一类用法错误出现了 ${slugN} 次：${SLUG_TEXT[slug as UsageSlug] ?? SLUG_TEXT.other}；动手前先对照 agent-guide 里的字段表`,
    });
  }
  const exits = (code: number): number => cmds.filter((e) => e.exit === code).length;
  const walls = exits(20);
  if (walls >= LOGIN_WALL_MIN) {
    out.push({ id: 'login-wall-repeat', audience: 'agent', impact: walls * 10, evidence: { count: walls }, doc: `${DOC_GUIDE}#退出码`, text: `撞到登录墙（20）${walls} 次：请人先运行 login 再开会话；agent 不要自己填密码` });
  }
  const waits = exits(21);
  if (waits >= APPROVAL_WAIT_MIN) {
    out.push({ id: 'approval-wait-repeat', audience: 'agent', impact: waits * 10, evidence: { count: waits }, doc: `${DOC_GUIDE}#退出码`, text: `等人批准（21）${waits} 次：每次都占人的一次点击；先把需要批准的事攒齐、说清楚，再请人处理` });
  }
  const humans = exits(22);
  if (humans >= NEEDS_HUMAN_MIN) {
    out.push({ id: 'needs-human-repeat', audience: 'agent', impact: humans * 10, evidence: { count: humans }, doc: `${DOC_GUIDE}#退出码`, text: `要人处理（22）${humans} 次：先看 status 和 doctor 的输出与 next，再请人处理` });
  }
  const pq = sessions.filter((e) => num(e, 'blocked_pq') > 0).length;
  if (pq >= PERSISTED_SESSIONS_MIN) {
    out.push({
      id: 'persisted-across-sessions', audience: 'agent', impact: pq * 10, evidence: { sessions: pq }, doc: `${DOC_REF}#Allowing writes on read-only hosts`,
      text: `${pq} 场会话里有持久化查询被拦：只读下这类页面的数据常加载不出来；请人看 rules.json 的 persistedQueries（哈希只能由人加）；只读从哪来要分清：是你自己给 open 加了 --readonly 的，去掉它重开；来自 rules.json 或人登录时的选择的，重开仍只读，请人决定改规则`,
    });
  }
  const ops = sessions.reduce((n, e) => n + num(e, 'ops'), 0);
  const evals = sessions.reduce((n, e) => n + num(e, 'evals'), 0);
  if (sessions.length >= EVAL_SESSIONS_MIN && ops > 0 && evals / ops > EVAL_SHARE_MIN) {
    out.push({
      id: 'eval-across-sessions', audience: 'maintainer', impact: evals, evidence: { evals, ops, sessions: sessions.length }, doc: `${DOC_GUIDE}#每个 op 的字段`,
      text: `最近 ${sessions.length} 场会话里 eval 占了 ${Math.round((evals / ops) * 100)}%（${evals}/${ops}）：内核可能缺按条件找元素、读请求摘要、每步耗时这类内置能力`,
    });
  }
  return out.sort((a, b) => b.impact - a.impact || (a.id < b.id ? -1 : 1));
}
