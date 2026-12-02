import type { Decision, RequestInfo } from '../driver/types.ts';
import type { Mode } from '../shared/protocol.ts';
import type { Declaration } from './approval-store.ts';
import { graphqlKind, isMutationLikeUrl, isPersistedGet, isPersistedOnly, isStrictQuery, looksGraphql, operationsAre, pathIsGraphql, persistedGetHash, persistedHashes } from './graphql.ts';
import { DECLARABLE_METHODS } from './declarations.ts';
import { matchEndpoint, parseEndpoint } from './rules.ts';
import type { Endpoint, PersistedSet } from './rules.ts';

// 写策略（设计 5.3）。只读模式里只放行读（GET/HEAD/OPTIONS）、严格的 GraphQL query，和组级白名单里的写（读型 POST、持久化查询、
// 经批准的放行声明）；其余一律拦，拿不准的也拦（失败关闭）。登出先于一切：命中就拦。
// reason 只给报告分组用，放行时是 null；allowedBy 是白名单放行的依据，其余放行和所有拦截都是 null。
export type BlockReason = 'method' | 'graphql-mutation' | 'persisted-query' | 'redirected-write' | 'unattributed' | 'other-group' | 'logout' | 'denied';
export type AllowedBy = 'read-post' | 'persisted-query' | 'declared';
export interface PolicyVerdict { decision: Decision; reason: BlockReason | null; allowedBy: AllowedBy | null }

// 一次判定要用的上下文：有效模式，和已经按组选好的清单（内核组装，策略不认识组）。
export interface PolicyCtx {
  mode: Mode;
  logout: readonly Endpoint[];
  readPosts: readonly Endpoint[];
  persisted: readonly PersistedSet[];
  declared: readonly Declaration[];
}
export const DEFAULT_CTX: PolicyCtx = Object.freeze({ mode: 'default', logout: Object.freeze([]), readPosts: Object.freeze([]), persisted: Object.freeze([]), declared: Object.freeze([]) });

export interface WritePolicy {
  decide(req: RequestInfo, ctx: PolicyCtx): PolicyVerdict;                                                   // 属于某个会话的页发出的请求
  // 归不到任何会话或登录页的请求；logout 是请求目标主机所在组的登出接口（只读时命中就拦）。不放行任何白名单里的写。
  // denied：请求的顶层页或目标主机是不允许的域名（不看授权，认不出归属就失败关闭）：不分方法一律 403，先于 anyReadonly 和登出名单。
  decideUnattributed(req: RequestInfo, ctx: { anyReadonly: boolean; logout: readonly Endpoint[]; denied: boolean }): PolicyVerdict;
}

export const BLOCK_MESSAGE = 'blocked by e2k read-only mode';
export const DENY_MESSAGE = 'blocked by e2k: host not allowed';

const PASS: PolicyVerdict = Object.freeze({ decision: Object.freeze({ action: 'continue' as const }), reason: null, allowedBy: null });
const PASS_NO_REDIRECT: PolicyVerdict = Object.freeze({ decision: Object.freeze({ action: 'continue' as const, followRedirects: false as const }), reason: null, allowedBy: null });

// 白名单放行：一律不跟重定向（写不能被 307/308 带到没判过的地方；跨源的保证见 docs/reference.md Known M1 gaps）。
function allow(allowedBy: AllowedBy): PolicyVerdict {
  return Object.freeze({ decision: Object.freeze({ action: 'continue' as const, followRedirects: false as const }), reason: null, allowedBy });
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const isSafeMethod = (method: string): boolean => SAFE_METHODS.has(method.toUpperCase());

function block(req: RequestInfo, reason: BlockReason): PolicyVerdict {
  const decision: Decision = req.isNavigation
    ? { action: 'fulfill', status: 403, contentType: 'text/html; charset=utf-8', body: `<!doctype html><meta charset="utf-8"><title>e2k</title><p>${BLOCK_MESSAGE}</p>` }
    : { action: 'fulfill', status: 403, contentType: 'application/json', body: JSON.stringify({ error: BLOCK_MESSAGE }) };
  return { decision, reason, allowedBy: null };
}

// 不允许的域名（denied）：任何方法一律拦，原因 denied。子资源回 403 JSON；导航直接 abort，不回页面：
// 回的页面会提交在被拦的 URL 上，页面源就是 deny 主机，脚本能读写那个源的 cookie 和存储（R4a）。
export function blockDenied(req: RequestInfo): PolicyVerdict {
  const decision: Decision = req.isNavigation
    ? { action: 'abort' }
    : { action: 'fulfill', status: 403, contentType: 'application/json', body: JSON.stringify({ error: DENY_MESSAGE }) };
  return { decision, reason: 'denied', allowedBy: null };
}

// 跨组导航的提示（组名只含小写字母、数字、_、-）：写进 403 页面，也进 step 的 notices。
export function otherGroupMessage(targetGroup: string, ownGroup: string): string {
  return `这个域名属于组 ${targetGroup}，当前 profile 是组 ${ownGroup} 的。请用 --profile ${targetGroup} 另开会话。`;
}

// 顶层导航去了别的组的域名：回一张 403 页面，不放行。host 是已脱敏的目标主机；页面上的转义由这里做。
export function blockOtherGroup(host: string, targetGroup: string, ownGroup: string): PolicyVerdict {
  const esc = host.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const body = `<!doctype html><meta charset="utf-8"><title>e2k</title><p>${otherGroupMessage(targetGroup, ownGroup)}</p><p>目标主机：${esc}</p>`;
  return { decision: { action: 'fulfill', status: 403, contentType: 'text/html; charset=utf-8', body }, reason: 'other-group', allowedBy: null };
}

// 顶层导航去了没授权的不允许的域名：回 blockDenied 的 403 页，不放行；这句进 step 的 notices。host 是已脱敏的目标主机。
export function deniedNavMessage(host: string): string {
  return `这个域名是「不允许」的，没经批准不能打开：${host}`;
}

// 会话已冻结：它所有页的所有请求，含 GET，一律拦。
// 进了别的组的域名：回 403，原因记 other-group，导航回一张页面（组名只含小写字母、数字、_、-，不用转义）；group 为 null 是判断不出归属（失败关闭）。
// 进了不允许的域名（denied 为 true）：原因记 denied，导航 abort（不回页面，原因同 blockDenied），其余回 403 JSON。
export function frozenMessage(group: string | null): string {
  return group === null ? '会话已冻结：页面经重定向去了判断不出归属的域名。请关掉这个会话，重新开。'
    : `会话已冻结：页面经重定向进了组 ${group} 的域名。请关掉这个会话，用 --profile ${group} 另开。`;
}

export function blockFrozen(req: RequestInfo, group: string | null, denied = false): PolicyVerdict {
  if (denied) {
    const decision: Decision = req.isNavigation
      ? { action: 'abort' }
      : { action: 'fulfill', status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'blocked by e2k: session frozen after a redirect into a host not allowed' }) };
    return { decision, reason: 'denied', allowedBy: null };
  }
  const decision: Decision = req.isNavigation
    ? { action: 'fulfill', status: 403, contentType: 'text/html; charset=utf-8', body: `<!doctype html><meta charset="utf-8"><title>e2k</title><p>${frozenMessage(group)}</p>` }
    : { action: 'fulfill', status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'blocked by e2k: session frozen after a cross-group redirect' }) };
  return { decision, reason: 'other-group', allowedBy: null };
}

// 登出名单的匹配：拦截名单窄了是漏拦（失败开放），所以和放行名单（精确匹配）不同，按路径匹配：先去掉请求 URL 的 fragment 和查询串，
// 路径结尾的单个 `/` 视为等同（名单写 /logout 命中 /logout/，写 /logout/ 命中 /logout）。主机、协议、端口、方法仍要一致。
function logoutHit(list: readonly Endpoint[], req: RequestInfo): boolean {
  const url = req.url;
  const cut = [url.indexOf('#'), url.indexOf('?')].filter((i) => i >= 0);
  const bare = cut.length === 0 ? url : url.slice(0, Math.min(...cut));
  const variants = [bare, bare.endsWith('/') ? bare.slice(0, -1) : `${bare}/`];
  return list.some((e) => variants.some((u) => matchEndpoint(e, req.method, u)));
}

const anyMatch = (list: readonly Endpoint[], req: RequestInfo): boolean => list.some((e) => matchEndpoint(e, req.method, req.url));

// 放行声明命中：方法和 URL 命中（URL 按接口写法匹配，带查询串的请求不会命中）；带 operation 的，请求体每一项的 operationName 都要等于它。
// 不带 operation 的声明只放行「这个地址上的非 GraphQL 写和 GraphQL query」（R2）：graphqlKind 是 mutation、subscription 的都不归它；
// unknown（截断、重复 query 键、multipart、表单、别的持久化形状、/graphql 上读不到体）在 graphql 路径上也不归它，
// 在别的路径上只要体的原文没有 `mutation` 这个词就归它（`{"query":"shoes"}` 发到普通搜索接口是普通 REST 写）。
// 只带哈希的持久化查询不归任何声明（带不带 operation 都一样）。声明读不懂就当没命中（失败关闭）。mutationOnly：只认带 operation 的声明。
function declaredHit(req: RequestInfo, declared: readonly Declaration[], mutationOnly: boolean): boolean {
  if (isPersistedOnly(req.body)) return false;   // 只带哈希的持久化查询：文档看不到，operationName 是客户端自报的，任何声明都不覆盖
  const kind = graphqlKind(req.body, req.contentType, req.url);
  // R24：读不到体（body 为 null）的非安全方法写，只在非 GraphQL 路径上归不带 operation 的声明（人声明了这个地址，它的无体写照样放行）；
  // GraphQL 路径上看不到体就不知道是不是 mutation，不放。
  const bodyKnown = req.body !== null || !pathIsGraphql(req.url);
  const restUnknown = kind === 'unknown' && !pathIsGraphql(req.url) && !/\bmutation\b/.test(req.body ?? '');
  return declared.some((d) => {
    if (mutationOnly && d.operation === null) return false;
    try {
      const e = parseEndpoint({ method: d.method, url: d.url }, 'declaration', { methods: DECLARABLE_METHODS });
      if (!matchEndpoint(e, req.method, req.url)) return false;
    } catch {
      return false;
    }
    return d.operation === null ? bodyKnown && (kind === null || kind === 'query' || restUnknown) : operationsAre(req.body, d.operation);
  });
}

// GET 形式的持久化查询能不能走白名单：哈希形状严格，且在某个白名单接口（POST 写法，这里不看方法）上；URL 的查询串和片段不参与接口匹配。
function persistedGetAllowed(req: RequestInfo, ctx: PolicyCtx): boolean {
  const hash = persistedGetHash(req.url);
  if (hash === null) return false;
  const cut = [req.url.indexOf('#'), req.url.indexOf('?')].filter((i) => i >= 0);
  const bare = cut.length === 0 ? req.url : req.url.slice(0, Math.min(...cut));
  return ctx.persisted.some((p) => matchEndpoint({ ...p.endpoint, method: '*' }, req.method, bare) && p.hashes.includes(hash));
}

// 只读模式的判定顺序（顺序就是语义，不能换）：
// ① 命中登出 → 拦（任何方法，先于一切）；② 安全方法无体 → 照 M2a；③ 判出 mutation → 只有带 operation 的声明命中才放行，否则拦；
// ④ 命中读型 POST 且体不像 GraphQL → 放行；⑤ 持久化查询：体形状严格、URL 命中某个接口、哈希全在它的白名单里 → 放行；
// ⑥ 命中放行声明 → 放行；⑦ M2a 其余：持久化查询拦、严格 query（只在 graphql 路径上）放行、其余拦 method。
// ②里的安全方法：URL 带持久化查询（GET ?extensions=…persistedQuery…）也拦，除非哈希在这个接口的白名单里。
function decideReadonly(req: RequestInfo, ctx: PolicyCtx): PolicyVerdict {
  if (logoutHit(ctx.logout, req)) return block(req, 'logout');
  if (isSafeMethod(req.method) && req.body === null) {
    if (isMutationLikeUrl(req.url)) return block(req, 'graphql-mutation');
    if (isPersistedGet(req.method, req.url)) return persistedGetAllowed(req, ctx) ? allow('persisted-query') : block(req, 'persisted-query');
    return PASS;
  }
  if (graphqlKind(req.body, req.contentType, req.url) === 'mutation' || isMutationLikeUrl(req.url)) {
    return declaredHit(req, ctx.declared, true) ? allow('declared') : block(req, 'graphql-mutation');
  }
  // application/graphql 的体是一份文档，不是 JSON：也算 GraphQL。
  const isDoc = (req.contentType ?? '').split(';')[0]!.trim().toLowerCase() === 'application/graphql';
  // graphqlKind 是 unknown（截断的体、multipart 上传、/graphql 路径上的怪体……）也不当读型 POST：拿不准是不是 GraphQL，就当它是。
  // R24：读不到体（body 为 null；安全方法无体已在②放行）时不走读型 POST：失败关闭，落到后面的判断（多数是 method）。
  if (anyMatch(ctx.readPosts, req) && req.body !== null && !looksGraphql(req.body) && !isDoc && graphqlKind(req.body, req.contentType, req.url) === null) return allow('read-post');
  const hashes = persistedHashes(req.method, req.body, req.contentType);
  if (hashes !== null && ctx.persisted.some((p) => matchEndpoint(p.endpoint, req.method, req.url) && hashes.every((h) => p.hashes.includes(h)))) {
    return allow('persisted-query');
  }
  if (declaredHit(req, ctx.declared, false)) return allow('declared');
  if (isPersistedOnly(req.body)) return block(req, 'persisted-query');
  if (isStrictQuery(req.method, req.body, req.contentType, req.url)) return PASS_NO_REDIRECT;
  return block(req, 'method');
}

export const policy: WritePolicy = Object.freeze({
  decide(req: RequestInfo, ctx: PolicyCtx): PolicyVerdict {
    if (ctx.mode === 'default') return PASS;
    if (ctx.mode === 'readonly') return decideReadonly(req, ctx);
    if (ctx.mode === 'denied') return blockDenied(req);
    return { decision: { action: 'abort' }, reason: 'method', allowedBy: null };   // 不认识的模式
  },
  decideUnattributed(req: RequestInfo, ctx: { anyReadonly: boolean; logout: readonly Endpoint[]; denied: boolean }): PolicyVerdict {
    if (ctx.denied) return blockDenied(req);
    if (!ctx.anyReadonly) return PASS;
    if (logoutHit(ctx.logout, req)) return block(req, 'logout');
    // 与会话路径的只读判定同口径（decideReadonly ②③）：安全方法也要无体、URL 不像 mutation 才放行，否则弹窗里的 GET ?query=mutation{…} 会带着 cookie 写。
    // 命中 mutation 样的 URL 记 graphql-mutation（与会话路径同一原因）；带体的安全方法记 unattributed。白名单里的写仍一概不放行。
    if (isSafeMethod(req.method)) {
      if (req.body !== null) return block({ ...req, isNavigation: false }, 'unattributed');
      if (isMutationLikeUrl(req.url)) return block({ ...req, isNavigation: false }, 'graphql-mutation');
      // 持久化查询的 GET 也拦（R4）；未归属请求不看白名单，一律拦。
      return isPersistedGet(req.method, req.url) ? block({ ...req, isNavigation: false }, 'persisted-query') : PASS;
    }
    return block({ ...req, isNavigation: false }, 'unattributed');
  },
});

// 留给测试：一律放行。
export const allowAllPolicy: WritePolicy = Object.freeze({ decide: (): PolicyVerdict => PASS, decideUnattributed: (): PolicyVerdict => PASS });
