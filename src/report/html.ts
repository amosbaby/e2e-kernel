import type { ActionRecord, WriteRecord } from '../kernel/recorder.ts';
import { escapeHtml } from '../shared/escape.ts';
import { conflictText } from '../shared/protocol.ts';
import type { Outcome, VerdictValue } from '../shared/protocol.ts';
import { REDACTED, redactBody, redactSelector, redactText, redactUrl, safely } from '../shared/redact.ts';
import type { BlockedSummaryRow, ClosedBy, DeclarationRecord, RunResult, SupersededEntry } from './result.ts';
import type { ModeChange } from '../kernel/recorder.ts';

// 报告页（设计 5.3）。纯函数，不含脚本，不引外部资源。
// 页面内容的处理顺序固定：先脱敏、再截断、最后 escapeHtml。脱敏出错时给固定标记，绝不输出原值。
// 内核自己的值（会话名、路径、操作名）不脱敏，只 escapeHtml。选择器在 store.ts 的 sanitize 里已经按选择器规则脱敏过，这里再过一遍并转义。

const CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";
const SHOT_PATH = /^shots\/\d{2,}(-[a-z0-9][a-z0-9-]{0,39})?\.(jpg|png)$/;
const VIDEO_PATH = /^video\.webm$/;
const TRACE_PATH = /^trace\.zip$/;
const DISPLAY_MAX = 500;

const VERDICT_TEXT: Record<VerdictValue, string> = {
  pass: '通过', fail: '不通过', exists: '存在', absent: '不存在', undetermined: '无法判断',
};
const OUTCOME_TEXT: Record<Outcome, string> = {
  'ok': '完成', 'match': '相符', 'mismatch': '不符', 'failed': '执行失败', 'not-run': '未执行',
};
const CLOSED_BY_TEXT: Record<ClosedBy, string> = {
  'agent': 'agent 关闭会话', 'idle-timeout': '闲置超时', 'kernel-shutdown': '内核关闭',
  'browser-gone': '浏览器被关闭', 'page-gone': '会话的页面被关闭',
};

const MODE_REASON_TEXT: Record<ModeChange['reason'], string> = {
  'rule': '规则命中', 'forced': '--readonly 强制', 'no-rule': '无规则命中', 'host-choice': '登录时选的模式',
};
const BLOCK_REASON_TEXT: Record<BlockedSummaryRow['reason'], string> = {
  'method': '非读方法', 'graphql-mutation': 'GraphQL mutation', 'persisted-query': '持久化查询',
  'redirected-write': '重定向的写', 'unattributed': '未归属的写', 'other-group': '跨组导航', 'logout': '登出', 'denied': '不允许的域名', 'unknown': '原因不明',
};
const TARGET_MODE_TEXT: Record<string, string> = { denied: '不允许' };   // 其余模式（readonly）原样显示
const ALLOWED_BY_TEXT: Record<NonNullable<WriteRecord['allowedBy']>, string> = {
  'read-post': '读型 POST 白名单', 'persisted-query': '持久化查询白名单', 'declared': '放行声明',
};

const APPROVED_TEXT: Record<DeclarationRecord['approved'], string> = {
  'dialog': '弹框批准', 'remembered': '沿用之前的批准',
};

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…[已截断，共 ${s.length} 字符]` : s;
}

// 页面内容：脱敏 → 截断 → 转义。非字符串进 redactText 会抛错，同样落到固定标记。
function page(v: unknown, max = DISPLAY_MAX): string {
  return escapeHtml(clip(safely(() => redactText(v as string)), max));
}

// 选择器：同样脱敏 → 截断 → 转义，只是按选择器的规则（`[名字=值]` 不吞掉后面的选择器）。
function pageSelector(v: unknown): string {
  return escapeHtml(clip(safely(() => redactSelector(v as string)), DISPLAY_MAX));
}

function pageUrl(v: unknown): string {
  return escapeHtml(clip(safely(() => redactUrl(v as string)), DISPLAY_MAX));
}

function pageBody(v: unknown): string {
  return escapeHtml(clip(safely(() => redactBody(v as string, null) ?? REDACTED), DISPLAY_MAX));
}

// 内核自己的值：只转义。
function own(v: unknown): string {
  return escapeHtml(typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : REDACTED);
}

function scalar(v: string | number | boolean | null | undefined): string {
  if (typeof v === 'string') return page(v);
  return v === undefined ? '' : escapeHtml(String(v));
}

function outcomeText(o: Outcome): string {
  return OUTCOME_TEXT[o] ?? '未知';
}

function listOrNone(items: string[]): string {
  return items.length === 0 ? '<p>无</p>' : `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;
}

function targetCell(a: ActionRecord): string {
  if (a.target === undefined) return '';
  const given = `<code>${own(a.target.given)}</code>`;
  const stable = a.target.stable;
  return stable === null || stable.selector === a.target.given ? given : `${given}<br>稳定选择器 <code>${own(stable.selector)}</code>`;
}

function detailCell(a: ActionRecord): string {
  const parts: string[] = [];
  if (a.op.op === 'assert') parts.push(`实测 <code>${scalar(a.actual)}</code>，期望 <code>${scalar(a.expected)}</code>`);
  if (a.output !== undefined) parts.push(`返回值 <code>${page(a.output)}</code>`);
  if (a.outputOmitted === true) parts.push('返回值未记录（页面有密码框，或判断不出）');
  if (a.jsHash !== undefined) parts.push(`源码哈希 <code>${own(a.jsHash)}</code>`);
  if (a.error !== undefined) parts.push(`错误 ${page(a.error)}`);
  if (Array.isArray(a.hints) && a.hints.length > 0) parts.push(`诊断<br>${a.hints.map((h) => page(h)).join('<br>')}`);
  return parts.join('<br>');
}

function shotCell(a: ActionRecord): string {
  if (a.shot === undefined) return '';
  // 路径只接受固定形状的值；别的一律不当图片用。
  return SHOT_PATH.test(a.shot) ? `<img src="${escapeHtml(a.shot)}" alt="截图 ${escapeHtml(a.shot)}">` : '截图路径无效';
}

function stepRow(a: ActionRecord): string {
  return `<tr><td>${own(a.seq)}</td><td>${own(a.op.op)}</td><td>${targetCell(a)}</td>`
    + `<td class="outcome">${outcomeText(a.outcome)}</td><td>${detailCell(a)}</td><td>${shotCell(a)}</td></tr>`;
}

// GraphQL 摘要（R19）：operation 名和哈希前缀。读回来的老 result.json 没有 gql，或形状不对：当没有（不抛错）。
function gqlCell(w: WriteRecord): string {
  const g: unknown = w.gql;
  if (g === null || typeof g !== 'object' || Array.isArray(g)) return '';
  const { names, hashes8 } = g as Record<string, unknown>;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => page(x)) : []);
  const parts: string[] = [];
  const n = list(names);
  const h = list(hashes8);
  if (n.length > 0) parts.push(`operation <code>${n.join('</code>, <code>')}</code>`);
  if (h.length > 0) parts.push(`持久化查询哈希前缀 <code>${h.join('</code>, <code>')}</code>`);
  return parts.length === 0 ? '' : ` ${parts.join(' ')}`;
}

function writeItem(w: WriteRecord): string {
  const status = w.failed ? '失败' : w.status === null ? '无状态码' : String(w.status);
  const flag = w.targetMode === 'default' ? '' : ` <strong class="flag">非默认模式域名（${Object.hasOwn(TARGET_MODE_TEXT, w.targetMode) ? escapeHtml(TARGET_MODE_TEXT[w.targetMode]!) : own(w.targetMode)}）</strong>`;
  const body = w.bodyOmitted ? '<br>请求体未记录（发出它的页面有密码框，或判断不出）'
    : w.body === null ? '' : `<br>请求体 <code>${pageBody(w.body)}</code>`;
  // 放行依据：只有靠组级白名单放行的写才有；报告也可能从磁盘上读回来，不认识的值落到「未知」。
  const by = w.allowedBy === undefined ? '' : ` 放行依据 ${escapeHtml(Object.hasOwn(ALLOWED_BY_TEXT, w.allowedBy) ? ALLOWED_BY_TEXT[w.allowedBy] : '未知')}`;
  return `<li><code>${page(w.method)} ${pageUrl(w.url)}</code> 时间 ${own(w.at)} 状态码 ${own(status)}${by}${gqlCell(w)}${flag}${body}</li>`;
}

// 放行的写（R22）：默认只列 GraphQL 的条目（graphql 非 null，或 gql 有 operation 名）；其余靠上面的汇总表看，完整列表折进 <details>。
// 报告也可能从磁盘上读回来：老 result.json 没有 graphql / gql，或形状不对，一律当不是 GraphQL 条目（折起来，不抛错）。
function isGraphqlEntry(w: WriteRecord): boolean {
  if (typeof w.graphql === 'string') return true;
  const g: unknown = w.gql;
  if (g === null || typeof g !== 'object' || Array.isArray(g)) return false;
  const names = (g as Record<string, unknown>).names;
  return Array.isArray(names) && names.length > 0;
}

function allowedList(allowed: readonly WriteRecord[]): string {
  const key = allowed.filter(isGraphqlEntry);
  if (key.length === allowed.length) return `<ul>${allowed.map(writeItem).join('')}</ul>`;
  const head = key.length === 0 ? '' : `<ul>${key.map(writeItem).join('')}</ul>`;
  return `${head}<details><summary>全部 ${own(allowed.length)} 条放行的写</summary><ul>${allowed.map(writeItem).join('')}</ul></details>`;
}

// 汇总表：只有主机名、方法、GraphQL 类型和计数，不带路径和请求体；不含未归属的写。
function summaryTable(r: RunResult): string {
  const { summary, unattributed } = r.writes;
  if (summary.length === 0) return '';
  const rows = summary.map((e) => `<tr><td>${page(e.host)}</td><td>${page(e.method)}</td><td>${e.graphql === null ? '—' : page(e.graphql)}</td>`
    + `<td>${own(e.allowed)}</td><td>${own(e.blocked)}</td></tr>`).join('');
  const n = unattributed.length;
  return `<table id="writes-summary"><thead><tr><th>主机</th><th>方法</th><th>GraphQL</th><th>放行</th><th>拦下</th></tr></thead><tbody>${rows}</tbody></table>`
    + `<p>不含未归属的写（${own(n)} 条${n > 0 ? '，见下' : ''}）</p>`;
}

function writesSection(r: RunResult): string {
  const { allowed, blocked, unattributed } = r.writes;
  let out = '<section id="writes"><h2>这次动了什么</h2>';
  if (allowed.length + blocked.length + unattributed.length === 0) return `${out}<p>无</p></section>`;
  out += summaryTable(r);
  const cut = r.writes.truncated;   // 老报告没有这个字段
  const cutNote = (shown: number, n: number | undefined): string => (typeof n === 'number' && n > 0 ? `<p>只列最近 ${own(shown)} 条，另有 ${own(n)} 条没有列出（汇总表按全量算）</p>` : '');
  if (allowed.length > 0) out += `<h3>放行的写</h3>${cutNote(allowed.length, cut?.allowed)}${allowedList(allowed)}`;
  if (blocked.length > 0) out += `<h3>被拦下的写</h3>${cutNote(blocked.length, cut?.blocked)}<ul>${blocked.map(writeItem).join('')}</ul>`;
  if (unattributed.length > 0) {
    out += '<h3>未归属的写</h3><p>发生在本会话期间、无法确定来自哪个页面，可能属于同时进行的其他会话或人手开的标签页。</p>'
      + `<ul>${unattributed.map(writeItem).join('')}</ul>`;
  }
  return `${out}</section>`;
}

// 「模式」一节下的四个小块（profile、放行声明、身份探针、冻结）：不另起顶层小节，每块只在这里出现一次。
// 报告也可能从磁盘上读回来：老版本没有的字段，整块（或该行）不出现，不抛错。

// profile：key 是 `组` 或 `组@槽`；借用别的组的登录时注明。
function profileBlock(r: RunResult): string {
  return `<div id="mode-profile"><h3>profile</h3><p>profile ${page(r.start.profile)}${r.start.borrowed === true ? '（借用）' : ''}</p></div>`;
}

// 放行声明：字段按页面内容处理（脱敏、转义），不认识的批准方式落到「未知」。
function declarationsBlock(r: RunResult): string {
  const list = Array.isArray(r.declarations) ? r.declarations : [];
  const head = '<div id="declarations"><h3>放行声明</h3>';
  if (list.length === 0) return `${head}<p>无</p></div>`;
  const items = list.map((d) => `<li><code>${page(d.method)} ${pageUrl(d.url)}</code> `
    + `${d.operation === null ? '这个地址上的非 GraphQL 写和 GraphQL query（mutation 和判不出类别的 GraphQL 不在内）' : `只放行 operation ${page(d.operation)}`}，`
    + `${escapeHtml(Object.hasOwn(APPROVED_TEXT, d.approved) ? APPROVED_TEXT[d.approved] : '未知')}</li>`);
  return `${head}<ul>${items.join('')}</ul></div>`;
}

// 身份探针：组没配身份（或老版本的 result.json 没有这个字段）整块不出现。只有组名和次数，不含页面上读到的任何文字。
function identityBlock(r: RunResult): string {
  const id = r.identity;
  if (id === null || id === undefined || typeof id !== 'object' || Array.isArray(id)) return '';
  const counts = `<p>组 ${page(id.group)}：核对 ${own(id.checks)} 次，跳过 ${own(id.skipped)} 次（登录墙、页面不在本组的主机上、借用时不核对）</p>`;
  return '<div id="identity"><h3>身份探针</h3>'
    + (id.mismatch === true ? '<p id="identity-mismatch" class="flag">身份不符：页面上的账号或租户不是组配置里期望的那个，这场会话在不符之后没有执行任何操作</p>' : '<p>未发现不符</p>')
    + `${counts}</div>`;
}

// 冻结：页面经重定向进了别的组的域名，会话此后不再执行任何操作。没冻结（或老版本没有这个字段）整块不出现。group 是 null 表示判断不出归属。
function frozenBlock(r: RunResult): string {
  const f = r.frozen;
  if (f === null || f === undefined || typeof f !== 'object' || Array.isArray(f)) return '';
  const where = f.denied === true ? '不允许的域名' : f.group === null || f.group === undefined ? '判断不出归属的域名' : `组 ${page(f.group)} 的域名`;
  const host = typeof f.host === 'string' && f.host !== '' ? ` ${page(f.host)}` : '';
  return `<div id="frozen"><h3>冻结</h3><p class="flag">页面经重定向进了${where}${host}，会话已冻结：此后所有请求一律被拦下，不再执行任何操作，需要关掉后重开</p></div>`;
}

const DENY_MODE_TEXT: Record<string, string> = { readonly: '只读', writable: '可写' };

// 不允许的域名：open 时批准的授权（主机、只读还是可写、可写时的放行清单）、借用的含不允许域名的组、冻结在不允许的域名、被拒的跳转次数。
// 四样都没有（或老版本的 result.json 没有这些字段、字段坏了）整块不出现。字段都按页面内容处理（脱敏、转义）；老记录里认不出的模式显示「未知」。
function denyBlock(r: RunResult): string {
  const start = r.start !== null && typeof r.start === 'object' ? r.start : null;
  const grant = start?.deny;
  const items: string[] = [];
  if (grant !== null && grant !== undefined && typeof grant === 'object' && !Array.isArray(grant) && typeof grant.host === 'string') {
    const allow = Array.isArray(grant.allow) ? grant.allow.filter((a) => a !== null && typeof a === 'object') : [];
    const mode = Object.hasOwn(DENY_MODE_TEXT, grant.mode) ? DENY_MODE_TEXT[grant.mode] : '未知';
    const list = allow.length === 0 ? '' : `<ul>${allow.map((a) => `<li><code>${page(a.method)} ${pageUrl(a.url)}</code> `
      + `${typeof a.operation === 'string' ? `只放行 operation ${page(a.operation)}` : '这个地址上的非 GraphQL 写和 GraphQL query（mutation 和判不出类别的 GraphQL 不在内）'}</li>`).join('')}</ul>`;
    items.push(`<p>人批准打开不允许的域名 ${page(grant.host)}，模式：${escapeHtml(mode!)}${mode === '可写' ? `，放行 ${allow.length} 条写` : ''}</p>${list}`);
  }
  if (typeof start?.borrowDeny === 'string') items.push(`<p>借用了组 ${page(start.borrowDeny)} 的登录，这个组里有不允许的域名（人批准了借用）</p>`);
  const f = r.frozen;
  if (f !== null && f !== undefined && typeof f === 'object' && !Array.isArray(f) && f.denied === true) {
    items.push(`<p class="flag">页面经重定向进了不允许的域名${typeof f.host === 'string' && f.host !== '' ? ` ${page(f.host)}` : ''}，会话已冻结</p>`);
  }
  const n = r.deniedNavigations;
  if (typeof n === 'number' && Number.isInteger(n) && n > 0) items.push(`<p>有 ${own(n)} 次跳转进不允许的域名被拒绝（没有打开页面，会话仍可用）</p>`);
  return items.length === 0 ? '' : `<div id="deny-hosts"><h3>不允许的域名</h3>${items.join('')}</div>`;
}

// 模式变更时间线：只有一条且是默认模式（或一条也没有）时写「全程默认模式」。host 是页面内容，脱敏后转义。
function modesSection(r: RunResult): string {
  const modes = Array.isArray(r.modes) ? r.modes : [];
  const rules = r.rules !== null && typeof r.rules === 'object' ? r.rules : { hash: null, count: 0, pendingHash: null };
  const approvedLine = rules.hash === null ? '<p>没有已批准的规则</p>' : `<p>收尾时生效的已批准规则 ${own(rules.count)} 条，哈希 <code>${own(rules.hash)}</code></p>`;
  const rulesLine = rules.pendingHash == null ? approvedLine
    : `${approvedLine}<p>另有未批准的规则文件，哈希 <code>${own(rules.pendingHash)}</code>（其中新增或改严（只读、不允许）的规则条目已按更严合并生效）</p>`;
  const tail = profileBlock(r) + declarationsBlock(r) + identityBlock(r) + frozenBlock(r) + denyBlock(r);
  let out = '<section id="modes"><h2>模式</h2>';
  if (modes.length === 0 || (modes.length === 1 && modes[0]!.mode === 'default')) return `${out}<p>全程默认模式</p>${rulesLine}${tail}</section>`;
  const rows = modes.map((m) => `<tr><td>${own(m.at)}</td><td>${page(m.host)}</td><td>${own(m.mode)}</td><td>${escapeHtml(MODE_REASON_TEXT[m.reason] ?? '未知')}</td></tr>`).join('');
  out += `<table><thead><tr><th>时间</th><th>主机</th><th>模式</th><th>原因</th></tr></thead><tbody>${rows}</tbody></table>`;
  return `${out}${rulesLine}${tail}</section>`;
}

// 被拦下的写（含未归属的）：主机名、方法、原因、次数，不带路径和请求体。
function blockedWritesSection(r: RunResult): string {
  const rows = Array.isArray(r.writes.blockedSummary) ? r.writes.blockedSummary : [];
  const head = '<section id="blocked-writes"><h2>被拦下的写（汇总）</h2>';
  if (rows.length === 0) return `${head}<p>没有</p></section>`;
  const body = rows.map((e) => `<tr><td>${page(e.host)}</td><td>${page(e.method)}</td><td>${escapeHtml(BLOCK_REASON_TEXT[e.reason] ?? '未知')}</td>`
    + `<td>${own(e.count)}</td><td>${e.unattributed ? '是' : '否'}</td></tr>`).join('');
  return `${head}<table><thead><tr><th>主机</th><th>方法</th><th>原因</th><th>次数</th><th>未归属</th></tr></thead><tbody>${body}</tbody></table></section>`;
}

function verdictSection(r: RunResult): string {
  let out = '<section id="sec-verdict"><h2>结论</h2>';
  if (r.verdict === null) {
    out += '<p id="verdict">agent 未提交结论</p>';
  } else {
    out += `<p id="verdict">${VERDICT_TEXT[r.verdict.value] ?? '未知'}</p><p id="verdict-by">agent 判定</p>`;
    if (r.verdict.because !== undefined) out += `<p id="verdict-because">${page(r.verdict.because)}</p>`;
  }
  const t = r.tallies;
  out += `<p id="tallies">相符 ${own(t.match)} / 不符 ${own(t.mismatch)} / 执行失败 ${own(t.failed)} / 未执行 ${own(t.notRun)}</p>`;
  if (r.consistency === 'conflict') {
    out += '<p id="conflict">结论与记录不一致</p>';
    const reasons = Array.isArray(r.conflicts) ? r.conflicts.map((c) => escapeHtml(conflictText(c))) : [];
    if (reasons.length > 0) out += `<ul id="conflict-reasons">${reasons.map((c) => `<li>${c}</li>`).join('')}</ul>`;
  }
  return `${out}</section>`;
}

// 被取代的失败；记录坏了（不是数组）就当作没有取代：失败关闭，宁可多列。
function recoveries(r: RunResult): SupersededEntry[] {
  return Array.isArray(r.superseded) ? r.superseded : [];
}

function opWithTarget(seq: unknown, op: unknown, target: unknown): string {
  return `序号 ${own(seq)} ${own(op)}${typeof target === 'string' ? ` <code>${pageSelector(target)}</code>` : ''}`;
}

function recoveredItem(e: SupersededEntry, sharedBy: number): string {
  const note = e.byReadOnly === true ? '（取代者是只读操作）' : '';
  const shared = sharedBy > 1 ? `（此取代者同时取代了 ${sharedBy} 个失败）` : '';
  return `${opWithTarget(e.failed, e.failedOp, e.failedTarget)} → 由 ${opWithTarget(e.by, e.byOp, e.byTarget)} 取代${note}${shared}`;
}

// 失败分两组：agent 声明已恢复的（内核对着记录校验过，并列出两边的操作），和没解决的。未执行的操作在「没做的」里。
function failuresSection(r: RunResult): string {
  const recovered = new Set(recoveries(r).map((e) => e.failed));
  const unresolved = r.actions.filter((a) => a.outcome === 'failed' && !recovered.has(a.seq))
    .map((a) => `${opWithTarget(a.seq, a.op.op, a.target?.given)}（执行失败）`);
  return '<section id="failures"><h2>失败的操作</h2>'
    + `<h3>已恢复的失败</h3>${listOrNone(recoveries(r).map((e, _i, all) => recoveredItem(e, all.filter((x) => x.by === e.by).length)))}`
    + `<h3>未解决的失败</h3>${listOrNone(unresolved)}</section>`;
}

function notDoneSection(r: RunResult): string {
  const recovered = new Set(recoveries(r).map((e) => e.failed));
  const items = [
    ...r.notDone.map((s) => page(s)),
    ...r.actions.filter((a) => a.outcome === 'not-run' && !recovered.has(a.seq)).map((a) => `步骤 ${own(a.seq)}：${own(a.op.op)}（未执行）`),
  ];
  return `<section id="not-done"><h2>没做的</h2>${listOrNone(items)}</section>`;
}

function findingsSection(r: RunResult): string {
  const items = r.findings.map((f) => `${f.verdict === undefined ? '' : `[${escapeHtml(VERDICT_TEXT[f.verdict] ?? '未知')}] `}<strong>${page(f.claim)}</strong><br>依据 ${page(f.basis)}`);
  return `<section id="findings"><h2>agent 的各条结论和依据</h2>${listOrNone(items)}</section>`;
}

function stepsSection(r: RunResult): string {
  const head = '<tr><th>序号</th><th>操作</th><th>目标</th><th>结果</th><th>详情</th><th>截图</th></tr>';
  const body = r.actions.length === 0 ? '<tr><td colspan="6">无</td></tr>' : r.actions.map(stepRow).join('');
  return `<section id="steps"><h2>步骤</h2><table>${head}${body}</table></section>`;
}

// 内核是不是以 --headless 启动的（没有窗口、不弹框）：老记录没有这个字段，整行不出现。
function headlessLine(r: RunResult): string {
  const h: unknown = r.driver.headless;
  return typeof h === 'boolean' ? `<p id="env-headless">无头：${h ? '是（浏览器没有窗口，没有人在场批准）' : '否'}</p>` : '';
}

// 驱动实际用的浏览器（老记录和假驱动没有这个字段，整行不出现）；自定义浏览器的 label 本身就是「自定义浏览器」，启动有额外窗口的另写明。
function browserLine(r: RunResult): string {
  const b = r.driver.browser;
  if (b === undefined) return '';
  const notes = [b.honorsNoStartupWindow ? '' : '启动时有额外窗口'].filter((n) => n !== '');
  return `<p>浏览器：${own(b.label)}${b.version === undefined ? '' : `（${own(b.version)}）`}${notes.length > 0 ? `；${own(notes.join('；'))}` : ''}</p>`;
}

// 录制（open --record）：没录就整段不出现。视频内嵌（只认固定文件名，不照记录里的任意路径拼地址）；trace 只给打开方法。
// 文件含页面内容，trace 里还有请求头（cookie、令牌）：提醒按机密保管。
function recordSection(r: RunResult): string {
  const rec = r.start.record;
  if (rec === undefined || rec === null) return '';
  const video = typeof rec.video === 'string' && VIDEO_PATH.test(rec.video)
    ? `<video controls preload="metadata" width="640" src="${rec.video}"></video>` : '<p>视频：没有录成</p>';
  const trace = typeof rec.trace === 'string' && TRACE_PATH.test(rec.trace)
    ? `<p>trace：<code>${rec.trace}</code>（只截图和网络，没有 DOM 快照）。在记录目录里运行 <code>npx playwright show-trace trace.zip</code> 查看。</p>`
    : rec.level === 'trace' ? '<p>trace：没有录成</p>' : '';
  const warnings = Array.isArray(rec.warnings) ? rec.warnings.map((w) => own(w)) : [];
  const stopped = rec.stopped === undefined ? ''
    : `<p id="record-stopped">录制在 ${own(rec.stopped.at)} 停止：${rec.stopped.reason === 'denied-navigation' ? '页面尝试导航到不允许的主机（已被拦下）' : '页面导航到了非默认模式的主机'} ${own(rec.stopped.host)}（${own(rec.stopped.reason)}）。这之前录到的保留在上面，之后的没有录。</p>`;
  return '<section id="record"><h2>录制</h2>'
    + `<p>范围：${rec.level === 'trace' ? '视频加 trace' : '只录视频'}。这些文件录下了页面上的内容，trace 的请求头里有 cookie 和令牌：这个记录目录按机密保管，不要发出去。</p>`
    + `${stopped}${video}${trace}${warnings.length > 0 ? `<h3>录制警告</h3>${listOrNone(warnings)}` : ''}</section>`;
}

function envSection(r: RunResult): string {
  const caps = r.driver.capabilities;
  const hosts = r.hosts.map((h) => `<li>${page(h.host)}：${own(h.mode)}</li>`);
  const capLines = [
    `网络层拦截：${own(caps.networkInterception)}`, `跨进程 iframe：${own(caps.crossProcessIframes)}`,
    `原生表单提交：${own(caps.nativeFormSubmit)}`, `SharedWorker：${own(caps.sharedWorkers)}`, `共用用户 profile：${own(caps.sharesUserProfile)}`,
    `可无头：${own(caps.canHeadless)}`, `选择器方言：${own(caps.selectorDialect)}`,
  ];
  const notes = [`Service Worker：${own(r.coverage.serviceWorkers)}`, `WebSocket 连接数：${own(r.coverage.webSockets)}`,
    ...r.coverage.notes.map((n) => own(n))];
  const vp = r.start.viewport === null ? '默认' : `${own(r.start.viewport.width)}×${own(r.start.viewport.height)}`;
  return '<section id="env"><h2>环境</h2>'
    + `<h3>域名和当时的模式</h3>${listOrNone(hosts)}`
    + `<h3>驱动和能力</h3><p>${own(r.driver.name)}</p>${browserLine(r)}${headlessLine(r)}${listOrNone(capLines)}`
    + `<h3>覆盖说明</h3>${listOrNone(notes)}`
    + `<p>起始地址 ${pageUrl(r.start.url)}，视口 ${vp}，触屏模拟 ${r.start.touch ? '是' : '否'}</p>`
    + `<p>开始 ${own(r.startedAt)}，结束 ${own(r.endedAt)}，结束方式 ${CLOSED_BY_TEXT[r.closedBy] ?? '未知'}，内核版本 ${own(r.kernelVersion)}</p>`
    + (r.blocked === 'login' ? '<p id="env-blocked">收尾时停在登录页</p>' : '')
    + (r.next === null ? '' : `<p>${own(r.next)}</p>`)
    + '</section>';
}

// 使用建议：只在会话收尾时算出了 insights 才有这一节（E2K_INSIGHTS=off 时没有）。静态文字，只给建议，不影响任何判定。
function insightsSection(r: RunResult): string {
  if (!Array.isArray(r.insights) || r.insights.length === 0) return '';
  const items = r.insights.map((i) => `${own(i.text)}（${own(i.id)}；文档 ${own(i.doc)}）`);
  return `<section id="insights"><h2>使用建议</h2>${listOrNone(items)}</section>`;
}

const STYLE = 'body{font:14px/1.5 -apple-system,system-ui,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#1d1d1f}'
  + 'h2{border-bottom:1px solid #ccc;padding-bottom:4px;margin-top:32px}table{border-collapse:collapse;width:100%}'
  + 'td,th{border:1px solid #ccc;padding:4px 8px;text-align:left;vertical-align:top}code{word-break:break-all}'
  + 'img{max-width:240px}.flag{color:#b00020}#conflict{color:#b00020;font-weight:bold}';

export function renderReport(r: RunResult): string {
  return `<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="${CSP}">`
    + `<title>e2e 报告 ${own(r.name)}</title><style>${STYLE}</style></head><body>`
    + `<h1>e2e 报告：${own(r.name)}（${own(r.session)}）</h1>`
    + verdictSection(r) + failuresSection(r) + notDoneSection(r) + findingsSection(r) + modesSection(r) + writesSection(r) + blockedWritesSection(r) + stepsSection(r) + insightsSection(r) + recordSection(r) + envSection(r)
    + '</body></html>\n';
}
