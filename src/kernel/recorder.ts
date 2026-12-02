import type { RequestInfo, Stable } from '../driver/types.ts';
import type { Op, Target } from '../shared/ops.ts';
import type { Mode, Outcome, RequestSummary } from '../shared/protocol.ts';
import { gqlSummary, graphqlKind, varTypes } from './graphql.ts';
import type { GqlSummary, GraphqlKind } from './graphql.ts';
import type { AllowedBy, BlockReason, PolicyVerdict } from './write-policy.ts';
import { REDACTED, redactBody, redactText, redactUrl, safely } from '../shared/redact.ts';

// 会话的记录（设计 5.7、5.8）：动作、写、请求摘要、到过的域名。进记录之前先脱敏。

export interface ActionRecord { seq: number; at: string; ms: number; op: Op; target?: { given: Target; stable: Stable | null };
  outcome: Outcome; actual?: string | number | boolean | null; expected?: string | number | boolean; error?: string; shot?: string;
  // 只在 eval 上出现：output 是已脱敏、截到 1000 字符的返回值；页面有密码类字段（或探测不出）时不记 output，改记 outputOmitted。
  // jsHash 是源码的 'sha256:' + 十六进制前 16 位（源码本身不进记录）。
  output?: string; outputOmitted?: boolean; jsHash?: string;
  // 失败时的诊断；页面有密码类字段（或探不出）时只有一条固定说明，不记页面文字。
  hints?: string[] }
export interface WriteRecord { id: string; at: string; method: string; url: string; status: number | null; failed: boolean;
  body: string | null; bodyOmitted: boolean; pageUrl: string | null; decision: 'allowed' | 'blocked'; targetMode: Mode;
  // 主机名：取自原始 url、单独脱敏（和 addHost 一样），汇总按它分组；取不到是 REDACTED。
  // graphql：null 表示不是 GraphQL；从原始请求体算，请求体不记录时照样算；拿不准是 'unknown'。
  host: string; graphql: GraphqlKind | null;
  // gql（R19）：GraphQL 请求的摘要，不是 GraphQL 时 null；只有 operation 名（已脱敏）、类别、持久化查询哈希前 8 位和变量名，没有任何值。同样从原始请求体算。
  gql: GqlSummary | null;
  // reason：被拦的原因，放行是 null；mode：判定当时的有效模式（targetMode 是请求目标主机自己的模式，两者可以不同）。
  reason: BlockReason | null; mode: Mode;
  // allowedBy：靠组级白名单（读型 POST、持久化查询、放行声明）放行的才有；其余放行、所有拦截都没有这个键。
  allowedBy?: AllowedBy }
// 模式变更时间线（设计 5.2）：host 已脱敏；rulesHash 是已批准规则（快照）的摘要，没有是 null；
// pendingRulesHash 是变化当时待批规则文件的摘要（它里面新增或改严（只读、不允许）的规则条目已经生效），没有待批是 null。
export interface ModeChange { at: string; host: string; mode: Mode; reason: 'rule' | 'forced' | 'no-rule' | 'host-choice'; rulesHash: string | null; pendingRulesHash: string | null }

const MAX_REQUESTS = 200;
const MAX_PAGE_PATH = 200;

const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// 不分大小写：fetch 不会把 patch 规范成大写，宁可多记一条写。
export function isWrite(method: string): boolean {
  return WRITE_METHODS.has(method.toUpperCase());
}

function hostOf(url: string): string {
  return safely(() => redactText(new URL(url).hostname));
}

// 分类出错（它一抛错会让 onRequest 中止这条写请求）给 'unknown'。
function classify(req: RequestInfo): GraphqlKind | null {
  try {
    return graphqlKind(req.body, req.contentType, req.url);
  } catch {
    return 'unknown';
  }
}

// 摘要出错同样不能让记录失败：和 classify 一致，给只有 'unknown' 的空摘要。
function summarize(req: RequestInfo): GqlSummary | null {
  try {
    return gqlSummary(req.body, req.contentType, req.url);
  } catch {
    return { names: [], kinds: ['unknown'], hashes8: [], varNames: [] };
  }
}

export function toWriteRecord(req: RequestInfo, verdict: PolicyVerdict, ctx: { mode: Mode; targetMode: Mode }, at: Date): WriteRecord {
  const { body, contentType, topUrl } = req;
  // 失败关闭：只有明确判断出「没有密码框」（false）才记体；true 和判断不出（null）都不记。
  const omit = body !== null && req.fromLoginForm !== false;
  return {
    id: req.id,
    at: at.toISOString(),
    method: safely(() => redactText(req.method)),
    url: safely(() => redactUrl(req.url)),
    status: null,
    failed: false,
    body: body === null || omit ? null : safely(() => redactBody(body, contentType) ?? REDACTED),
    bodyOmitted: omit,
    pageUrl: topUrl === null ? null : safely(() => redactUrl(topUrl)),
    decision: verdict.decision.action === 'continue' ? 'allowed' : 'blocked',
    targetMode: ctx.targetMode,
    host: hostOf(req.url),
    graphql: classify(req),
    gql: summarize(req),
    reason: verdict.reason,
    mode: ctx.mode,
    ...(verdict.allowedBy === null ? {} : { allowedBy: verdict.allowedBy }),
  };
}

// 发出请求的页面的路径：只取 pathname（没有查询串和片段），脱敏后再截；取不到给 null，脱敏出错给固定标记。
function pagePathOf(topUrl: string | null): string | null {
  if (topUrl === null) return null;
  return safely(() => redactText(new URL(topUrl).pathname)).slice(0, MAX_PAGE_PATH);
}

// 写请求的变量类型（没有值）；出错同样不能让记录失败，给 null（不带 vars）。
function varsOf(req: RequestInfo): RequestSummary['vars'] | null {
  if (!isWrite(req.method)) return null;
  try {
    return varTypes(req.body);
  } catch {
    return null;
  }
}

export class Recorder {
  readonly actions: ActionRecord[] = [];
  readonly writes: WriteRecord[] = [];
  readonly requests: RequestSummary[] = [];          // 只留最近 MAX_REQUESTS 条
  readonly hosts: { host: string; mode: Mode }[] = [];
  readonly modes: ModeChange[] = [];
  private blocked = 0;                                // 单调递增，供 read-only 的拦截计数用
  private deniedBlocked = 0;                          // 其中原因是 denied 的（不允许的域名拦的，不是只读规则拦的）
  private seq = 0;
  private requestSeq = 0;
  // 按驱动给的请求 id 找回记录。摘要表和 requests 一起只留最近 MAX_REQUESTS 条；写和 writes 一样不删。
  private readonly summaryByRequest = new Map<string, RequestSummary>();
  private readonly writeByRequest = new Map<string, WriteRecord>();
  // startMs 的零点：会话 open 的时刻；不给时以第一次 addRequest 为 0。startedAt 是摘要开始的时刻（durationMs 用）。
  private openedAtMs: number | undefined;
  private readonly startedAt = new WeakMap<RequestSummary, number>();

  constructor(opts?: { openedAt?: Date }) {
    this.openedAtMs = opts?.openedAt?.getTime();
  }

  // 整场会话从 1 起连续编号。
  nextSeq(): number {
    return ++this.seq;
  }

  // 下一个操作会拿到的序号（不占用）：放行声明在操作执行之前批准，要记下「这一批第一个操作」的序号。
  upcomingSeq(): number {
    return this.seq + 1;
  }

  addAction(r: ActionRecord): void {
    this.actions.push(r);
  }

  // 和上一条的模式相同就不记；host 在这里脱敏。
  noteMode(c: ModeChange): void {
    const last = this.modes[this.modes.length - 1];
    if (last !== undefined && last.mode === c.mode) return;
    this.modes.push({ ...c, host: safely(() => redactText(c.host)) });
  }

  // 被拦的写（addRequest 记下一条被拦的、或 completeRequest 把一条放行的改成被拦）的累计次数，只增不减。
  blockedEvents(): number {
    return this.blocked;
  }

  // 其中被「不允许的域名」拦下的（reason 为 denied）：step 的「只读模式」提示要把它们扣掉。
  deniedEvents(): number {
    return this.deniedBlocked;
  }

  // 每个请求都进 requests；写方法或被拦的请求（不管方法）另进 writes。摘要的 id 由这里生成：它在脱敏的跳过键 id 下面，不能用外来的串。
  addRequest(req: RequestInfo, verdict: PolicyVerdict, ctx: { mode: Mode; targetMode: Mode }, at: Date): void {
    const startedMs = at.getTime();
    this.openedAtMs ??= startedMs;
    const summary: RequestSummary = {
      id: `n${++this.requestSeq}`,
      method: safely(() => redactText(req.method)),
      url: safely(() => redactUrl(req.url)),
      status: null,
      resourceType: safely(() => redactText(req.resourceType)),
      opSeq: this.seq,
      startMs: Math.max(0, startedMs - this.openedAtMs),
      durationMs: null,
      pagePath: pagePathOf(req.topUrl),
    };
    const vars = varsOf(req);
    if (vars !== null) summary.vars = vars;
    this.startedAt.set(summary, startedMs);
    this.requests.push(summary);
    this.summaryByRequest.set(req.id, summary);
    if (this.requests.length > MAX_REQUESTS) this.requests.shift();
    if (this.summaryByRequest.size > MAX_REQUESTS) {
      const oldest = this.summaryByRequest.keys().next();
      if (oldest.done !== true) this.summaryByRequest.delete(oldest.value);
    }
    if (isWrite(req.method) || verdict.reason !== null) {
      const write = toWriteRecord(req, verdict, ctx, at);
      this.writes.push(write);
      this.writeByRequest.set(req.id, write);
      if (write.decision === 'blocked') {
        this.blocked++;
        if (write.reason === 'denied') this.deniedBlocked++;
      }
    }
  }

  // 这个 id 是自己记的才返回 true。摘要已被挤出、又不是写的请求认不出来，返回 false。
  // redirectRefused：驱动在首跳 3xx 时中止了重定向；那条写其实没有跟过去，改记成被拦的 redirected-write。
  // at：完成的时刻，给了才算 durationMs。
  completeRequest(id: string, status: number | null, failed: boolean, redirectRefused?: boolean, at?: Date): boolean {
    const summary = this.summaryByRequest.get(id);
    const write = this.writeByRequest.get(id);
    if (summary !== undefined) {
      summary.status = status;
      const startedMs = this.startedAt.get(summary);
      if (at !== undefined && startedMs !== undefined) summary.durationMs = Math.max(0, at.getTime() - startedMs);
    }
    if (write !== undefined) {
      write.status = status;
      write.failed = failed;
      if (redirectRefused === true && write.decision !== 'blocked') {
        write.decision = 'blocked';
        write.reason = 'redirected-write';
        delete write.allowedBy;   // 那条写没有跟过去：不再算「靠白名单放行」
        this.blocked++;
      }
    }
    return summary !== undefined || write !== undefined;
  }

  addHost(host: string, mode: Mode): void {
    const h = safely(() => redactText(host));
    if (!this.hosts.some((x) => x.host === h && x.mode === mode)) this.hosts.push({ host: h, mode });
  }
}
