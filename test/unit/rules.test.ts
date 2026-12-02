import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalStore } from '../../src/kernel/approval-store.ts';
import type { ModeResolver } from '../../src/kernel/mode.ts';
import { STRICTNESS, contentHash, createRulesResolver, groupOf, inspectRules, hostListed, matchEndpoint, matchRule, normalizeHost, parseEndpoint, parseRules } from '../../src/kernel/rules.ts';

type Io = NonNullable<Parameters<typeof createRulesResolver>[2]>;

test('normalizeHost lowercases, drops the port and one trailing dot, applies punycode', () => {
  assert.equal(normalizeHost('App.Example.COM.'), 'app.example.com');
  assert.equal(normalizeHost('app.example.com:8443'), 'app.example.com');
  assert.equal(normalizeHost('例子.example.com'), 'xn--fsqu00a.example.com');
  assert.equal(normalizeHost('127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeHost('[::1]'), '[::1]');
  assert.equal(normalizeHost('[::1]:8080'), '[::1]');
});

test('normalizeHost folds an IPv4-mapped IPv6 literal to the dotted IPv4 and leaves other IPv6 alone', () => {
  assert.equal(normalizeHost('[::ffff:127.0.0.1]'), '127.0.0.1');
  assert.equal(normalizeHost('[::ffff:7f00:1]'), '127.0.0.1');
  assert.equal(normalizeHost('[::FFFF:C0A8:101]:8080'), '192.168.1.1');
  assert.equal(new URL('http://[::ffff:127.0.0.1]/').hostname, '[::ffff:7f00:1]');   // 浏览器给出的就是这种写法
  assert.equal(normalizeHost('[::1]'), '[::1]');
  assert.equal(normalizeHost('[2001:db8::1]'), '[2001:db8::1]');
  assert.equal(normalizeHost('[::ffff:1:2:3]'), '[::ffff:1:2:3]');
  const r = parseRules('{"version":1,"rules":[{"match":"127.0.0.1","mode":"readonly"}],"loginHosts":["[::ffff:10.0.0.1]"]}');
  assert.equal(matchRule(r.rules, '[::ffff:7f00:1]')?.mode, 'readonly');
  assert.equal(hostListed(r.loginHosts, '[::ffff:a00:1]'), true);
});

test('normalizeHost rejects anything that is not a bare host', () => {
  for (const bad of ['evil.com/app.example.com', 'a@example.com', 'a b.com', '', 'a?b.com', 'a#b.com', 'a\\b.com', 'a\tb.com', 'a:b', '.', 'a..b.com', '.a.com']) {
    assert.throws(() => normalizeHost(bad), { code: 'usage' }, JSON.stringify(bad));
  }
});

test('parseRules and matchRule: exact beats wildcard, longer suffix beats shorter, boundaries are strict', () => {
  const r = parseRules(JSON.stringify({ version: 1, rules: [
    { match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'default' }], loginHosts: ['sso.example.com'] }));
  assert.equal(matchRule(r.rules, 'app.example.com')?.mode, 'default');
  assert.equal(matchRule(r.rules, 'x.example.com')?.mode, 'readonly');
  assert.equal(matchRule(r.rules, 'X.Example.com.')?.mode, 'readonly');
  assert.equal(matchRule(r.rules, 'example.com'), null);
  assert.equal(matchRule(r.rules, 'evilexample.com'), null);
  assert.equal(matchRule(r.rules, 'example.com.evil.org'), null);
  assert.equal(matchRule(parseRules('{"version":1,"rules":[{"match":"*.example.com","mode":"readonly"},{"match":"*.b.example.com","mode":"default"}]}').rules, 'a.b.example.com')?.mode, 'default');
  assert.equal(matchRule(parseRules('{"version":1,"rules":[{"match":"*.b.example.com","mode":"default"},{"match":"*.example.com","mode":"readonly"}]}').rules, 'a.b.example.com')?.mode, 'default');
  assert.deepEqual(r.loginHosts, ['sso.example.com']);
});

test('IPs match exactly only, and a wildcard never matches an IP', () => {
  const r = parseRules('{"version":1,"rules":[{"match":"127.0.0.1","mode":"readonly"},{"match":"[::1]","mode":"readonly"},{"match":"*.com","mode":"readonly"}]}');
  assert.equal(matchRule(r.rules, '127.0.0.1:3000')?.mode, 'readonly');
  assert.equal(matchRule(r.rules, '[::1]')?.mode, 'readonly');
  assert.equal(matchRule(r.rules, '127.0.0.2'), null);
  assert.equal(matchRule(r.rules, '8.8.8.8'), null);
});

test('hostListed uses the same matching', () => {
  assert.equal(hostListed(['sso.example.com', '*.example.org'], 'SSO.example.com.'), true);
  assert.equal(hostListed(['sso.example.com', '*.example.org'], 'a.example.org'), true);
  assert.equal(hostListed(['sso.example.com', '*.example.org'], 'example.org'), false);
  assert.equal(hostListed(['sso.example.com'], 'evilsso.example.com'), false);
  assert.equal(hostListed([], 'a.example.com'), false);
});

test('invalid patterns and files are config errors that do not echo the value', () => {
  for (const bad of ['*', '*.', '**.example.com', 'a.*.com', '*example.com', '*.127.0.0.1', '*.*.example.com', 'a b.com', '']) {
    assert.throws(() => parseRules(JSON.stringify({ version: 1, rules: [{ match: bad, mode: 'readonly' }] })), { code: 'usage' }, JSON.stringify(bad));
  }
  for (const bad of ['a.example.com:8443', '*.example.com:80', '[::1']) assert.throws(() => parseRules(JSON.stringify({ version: 1, rules: [{ match: bad, mode: 'readonly' }] })), { code: 'usage' }, bad);
  for (const bad of ['*', 'a.*.com']) assert.throws(() => parseRules(JSON.stringify({ version: 1, rules: [], loginHosts: [bad] })), { code: 'usage' });
  assert.deepEqual(parseRules('{"version":1,"rules":[{"match":"a.example.com","mode":"deny"}]}').rules, [{ match: 'a.example.com', mode: 'deny' }]);
  assert.throws(() => parseRules('{"version":1,"rules":[{"match":"a.example.com","mode":"bogus"}]}'), { code: 'usage' });
  assert.throws(() => parseRules('{"version":1,"rules":[{"match":"A.example.com","mode":"readonly"},{"match":"a.example.com.","mode":"default"}]}'), { code: 'usage' });
  assert.throws(() => parseRules('{"version":1,"rules":[],"loginHosts":["a.example.com","A.example.com."]}'), { code: 'usage' });
  assert.throws(() => parseRules('{"version":1,"rules":[{"match":"a.example.com","mode":"readonly","x":1}]}'), { code: 'usage' });
  assert.throws(() => parseRules('{"version":2,"rules":[]}'), { code: 'usage' });
  assert.throws(() => parseRules('{"rules":[]}'), { code: 'usage' });
  assert.throws(() => parseRules('{"version":1,"rules":[],"extra":1}'), { code: 'usage' });
  assert.throws(() => parseRules('{"version":1,"rules":{}}'), { code: 'usage' });
  assert.throws(() => parseRules('{"version":1,"rules":null}'), { code: 'usage', message: /rules must be an array/ });
  assert.throws(() => parseRules('{"version":1,"rules":[],"loginHosts":null}'), { code: 'usage', message: /loginHosts must be an array/ });
  assert.deepEqual(parseRules('{"version":1}'), { rules: [], loginHosts: [], groups: [] });   // 键不写才是空
  assert.throws(() => parseRules('[]'), { code: 'usage' });
  assert.throws(() => parseRules('not json'), { code: 'usage' });
  const secret = 'secret-host-name.example.com';
  try { parseRules(JSON.stringify({ version: 1, rules: [{ match: secret + '/x', mode: 'readonly' }] })); assert.fail('should throw'); } catch (e) {
    assert.ok(!(e as Error).message.includes('secret-host-name'));
  }
  try { parseRules('{"version":1,"secret-key-name":1}'); assert.fail('should throw'); } catch (e) { assert.equal((e as { code: string }).code, 'usage'); }
});

test('parseRules enforces the size limits', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ match: `h${i}.example.com`, mode: 'readonly' }));
  assert.equal(parseRules(JSON.stringify({ version: 1, rules: many(200) })).rules.length, 200);
  assert.throws(() => parseRules(JSON.stringify({ version: 1, rules: many(201) })), { code: 'usage' });
  const logins = (n: number) => Array.from({ length: n }, (_, i) => `l${i}.example.com`);
  assert.equal(parseRules(JSON.stringify({ version: 1, rules: [], loginHosts: logins(50) })).loginHosts.length, 50);
  assert.throws(() => parseRules(JSON.stringify({ version: 1, rules: [], loginHosts: logins(51) })), { code: 'usage' });
});

function fakeIo(initial: string | null) {
  const f = { text: initial, isFile: true, size: undefined as number | undefined, statCalls: 0, readCalls: 0, readThrows: false };
  const io: Io = {
    stat: () => { f.statCalls++; return f.text === null ? null : { isFile: f.isFile, size: f.size ?? Buffer.byteLength(f.text) }; },
    read: () => { f.readCalls++; if (f.readThrows) throw new Error('EACCES'); return f.text ?? ''; },
  };
  return { f, io };
}
const good = JSON.stringify({ version: 1, rules: [{ match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'default' }], loginHosts: ['sso.example.com'] });

const tmpDirs: string[] = [];
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });
function storeFile(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'e2k-rs-')));
  tmpDirs.push(d);
  return join(d, 'approvals.json');
}
// 一个全新的批准记录；resolver 的批准只走 approvePending 这条真路径。
function newStore(): ApprovalStore { return ApprovalStore.open(storeFile(), () => {}); }
function resolverOf(io: Io, store: ApprovalStore = newStore()): ModeResolver { return createRulesResolver('/x/rules.json', store, io); }
function approveNow(m: ModeResolver): void {
  const p = m.pending();
  assert.ok(p !== null, 'there is something pending');
  assert.equal(m.approvePending(p.hash), true);
}
const NO_STATE = { count: 0, hash: null, error: null, pending: null, pendingHash: null, approvals: 'absent', approvalsChanged: false };

test('resolver: no file and nothing approved means no rules and nothing pending', () => {
  const { io } = fakeIo(null);
  const m = resolverOf(io);
  assert.equal(m.resolve('anything.example.com'), 'default');
  assert.equal(m.ruleFor('anything.example.com'), null);
  assert.equal(m.isLoginHost('sso.example.com', 'default'), false);
  assert.deepEqual(m.state(), NO_STATE);
  assert.equal(m.pending(), null);
  assert.equal(m.approvePending(null), false);   // 没有待批的：什么都批不了
});

test('resolver: a good file is pending until approved; only the stricter of approved and pending applies meanwhile', () => {
  const { f, io } = fakeIo(null);
  const m = resolverOf(io);
  f.text = good;
  assert.equal(m.resolve('x.example.com'), 'default');  // resolve 和 state 不碰文件
  m.refresh();
  const s0 = m.state();
  assert.equal(s0.count, 0); assert.equal(s0.hash, null); assert.equal(s0.error, null);
  assert.deepEqual(s0.pending, { hash: s0.pending?.hash, tooLong: false });
  assert.match(s0.pending?.hash ?? '', /^sha256:[0-9a-f]{16}$/);   // 状态里只露短哈希
  assert.equal(s0.pendingHash, contentHash(good));
  assert.match(m.pending()?.hash ?? '', /^sha256:[0-9a-f]{64}$/);  // 待批的身份是完整 sha256
  // 待批文件里 *.example.com 只读：收紧立刻生效；app.example.com 的「默认」是放宽，要等批准（还不存在已批准的规则，所以也是 default）
  assert.equal(m.resolve('x.example.com'), 'readonly');
  assert.equal(m.resolve('X.example.com.'), 'readonly');
  assert.equal(m.ruleFor('x.example.com'), 'readonly');
  assert.equal(m.resolve('other.example.org'), 'default');
  assert.equal(m.isLoginHost('sso.example.com', 'default'), false);   // 白名单只认已批准的
  assert.equal(m.pending()?.text, good);
  approveNow(m);
  const s = m.state();
  assert.equal(s.count, 2); assert.equal(s.error, null); assert.equal(s.pending, null); assert.equal(s.approvalsChanged, false);
  assert.match(s.hash ?? '', /^sha256:[0-9a-f]{16}$/);
  assert.equal(m.resolve('x.example.com'), 'readonly');
  assert.equal(m.resolve('app.example.com.'), 'default');
  assert.equal(m.ruleFor('app.example.com'), 'default');
  assert.equal(m.ruleFor('other.example.org'), null);
  assert.equal(m.isLoginHost('SSO.example.com.', 'default'), true);
  assert.equal(m.isLoginHost('x.example.com', 'default'), false);
  assert.equal(m.pending(), null);
});

test('resolver: a file present at construction is pending too, not in effect', () => {
  const { io } = fakeIo(good);
  const m = resolverOf(io);
  assert.equal(m.resolve('x.example.com'), 'readonly');   // 更严的那份
  assert.equal(m.state().count, 0); assert.notEqual(m.state().pending, null);
  assert.equal(m.resolve('app.example.com'), 'default');   // 文件里 app 是例外（默认），没有只读那份可取
});

test('resolver: relaxing an approved readonly rule waits for approval, tightening applies at once', () => {
  const ro = JSON.stringify({ version: 1, rules: [{ match: 'app.example.com', mode: 'readonly' }] });
  const relaxed = JSON.stringify({ version: 1, rules: [{ match: 'app.example.com', mode: 'default' }] });
  const { f, io } = fakeIo(ro);
  const m = resolverOf(io);
  approveNow(m);
  assert.equal(m.resolve('app.example.com'), 'readonly');
  f.text = relaxed; m.refresh();
  assert.equal(m.resolve('app.example.com'), 'readonly');   // 放宽：批准前仍是更严的已批准那份
  assert.equal(m.ruleFor('app.example.com'), 'readonly');
  assert.deepEqual(m.pending()?.summary, ['~ 规则 app.example.com：只读→默认']);
  approveNow(m);
  assert.equal(m.resolve('app.example.com'), 'default');
  f.text = ro; m.refresh();
  assert.equal(m.resolve('app.example.com'), 'readonly');   // 收紧：不用批准就生效
  assert.equal(m.state().count, 1); assert.equal(m.state().pending?.tooLong, false);
});

test('resolver: an unapproved tightening stays in force when the file is later broken or deleted, until approved, reverted or replaced', () => {
  const deny = JSON.stringify({ version: 1, rules: [{ match: 'app.example.com', mode: 'deny' }, { match: 'ro.example.com', mode: 'readonly' }], groups: [{ name: 'g', hosts: ['app.example.com'] }] });
  const { f, io } = fakeIo(null);
  const m = resolverOf(io);
  f.text = deny; m.refresh();
  assert.equal(m.resolve('app.example.com'), 'denied');
  f.text = '{ not json'; m.refresh();
  assert.notEqual(m.state().error, null);
  assert.equal(m.resolve('app.example.com'), 'denied');      // 文件坏了：待批的收紧仍算
  assert.equal(m.resolve('ro.example.com'), 'readonly');
  f.text = null; m.refresh();
  assert.equal(m.resolve('app.example.com'), 'denied');      // 文件删了：同样
  f.text = JSON.stringify({ version: 1, rules: [{ match: 'ro.example.com', mode: 'default' }] }); m.refresh();
  assert.equal(m.resolve('app.example.com'), 'default');     // 换成另一份读得懂的规则：以新的为准
  assert.equal(m.resolve('ro.example.com'), 'default');
  f.text = deny; m.refresh();
  f.text = '{ not json'; m.refresh();
});

test('resolver: approving or reverting to the approved file drops the held tightening', () => {
  const ro = JSON.stringify({ version: 1, rules: [{ match: 'app.example.com', mode: 'readonly' }] });
  const { f, io } = fakeIo(null);
  const m = resolverOf(io);
  f.text = ro; m.refresh();
  approveNow(m);
  f.text = '{ not json'; m.refresh();
  assert.equal(m.resolve('app.example.com'), 'readonly');    // 已批准的规则本来就是只读
  const deny = JSON.stringify({ version: 1, rules: [{ match: 'app.example.com', mode: 'deny' }] });
  f.text = deny; m.refresh();
  assert.equal(m.resolve('app.example.com'), 'denied');
  f.text = ro; m.refresh();                                  // 改回和已批准的一致：放弃了待批的收紧
  assert.equal(m.resolve('app.example.com'), 'readonly');
  f.text = '{ not json'; m.refresh();
  assert.equal(m.resolve('app.example.com'), 'readonly');
});

test('resolver: groupHasDeny sees a deny held from a file that was broken afterwards, and fails closed on an internal error', () => {
  const deny = JSON.stringify({ version: 1, rules: [{ match: 'app.example.com', mode: 'deny' }], groups: [{ name: 'g', hosts: ['app.example.com'] }] });
  const { f, io } = fakeIo(null);
  const m = resolverOf(io);
  f.text = JSON.stringify({ version: 1, rules: [], groups: [{ name: 'g', hosts: ['app.example.com'] }] });
  m.refresh(); approveNow(m);
  assert.equal(m.groupHasDeny('g'), false);
  f.text = deny; m.refresh();
  assert.equal(m.groupHasDeny('g'), true);
  f.text = '{ not json'; m.refresh();
  assert.equal(m.groupHasDeny('g'), true);
});

test('resolver: approvePending with an old or wrong hash is refused and approves nothing', () => {
  const { f, io } = fakeIo(good);
  const m = resolverOf(io);
  const first = m.pending()?.hash ?? null;
  f.text = good.replace('"readonly"', '"default" ');
  m.refresh();
  assert.notEqual(m.pending()?.hash, first);
  assert.equal(m.approvePending(first), false);
  assert.equal(m.approvePending(null), false);
  assert.equal(m.approvePending('sha256:0000000000000000'), false);
  assert.equal(m.state().count, 0); assert.notEqual(m.state().pending, null);
  assert.equal(m.approvePending(m.pending()?.hash ?? null), true);
  assert.equal(m.state().count, 2);
});

test('resolver: approvePending writes the text held in memory, not whatever the file says by then', () => {
  const { f, io } = fakeIo(good);
  const m = resolverOf(io);
  const hash = m.pending()?.hash ?? null;
  f.text = JSON.stringify({ version: 1, rules: [{ match: 'evil.example.com', mode: 'default' }], loginHosts: ['evil.example.com'] });   // 批准前一刻被换了
  const reads = f.readCalls;
  assert.equal(m.approvePending(hash), true);
  assert.equal(f.readCalls, reads);                           // 没有重读文件
  assert.equal(m.isLoginHost('evil.example.com', 'default'), false);
  assert.equal(m.isLoginHost('sso.example.com', 'default'), true);
  assert.equal(m.resolve('x.example.com'), 'readonly');
  m.refresh();                                                // 现在的文件和刚批准的不一样：又是待批
  assert.notEqual(m.pending(), null);
});

test('resolver: an unchanged file keeps the same pending hash; a same-size edit is noticed', () => {
  const { f, io } = fakeIo(good);
  const m = resolverOf(io);
  const h1 = m.state().pending?.hash;
  m.refresh();
  assert.equal(m.state().pending?.hash, h1);
  f.text = good.replace('"readonly"', '"default" ');   // 字节数不变
  assert.equal(Buffer.byteLength(f.text), Buffer.byteLength(good));
  m.refresh();
  assert.notEqual(m.state().pending?.hash, h1);
  assert.equal(m.resolve('x.example.com'), 'default');   // 文件里没有只读了，也没有已批准的
});

test('resolver: a broken file leaves the approved rules in force, is an error and not pending; a fix clears it', () => {
  const { f, io } = fakeIo(good);
  const m = resolverOf(io);
  approveNow(m);
  const h1 = m.state().hash;
  f.text = '{"version":1,"rules":[{"match":"*","mode":"readonly"}]}';
  m.refresh();
  assert.equal(m.resolve('x.example.com'), 'readonly');
  assert.equal(m.resolve('app.example.com'), 'default');
  assert.equal(m.state().pending?.hash, m.pending()?.hash);
  f.text = '{"version":1,"rules":null}';
  m.refresh();
  assert.deepEqual({ ...m.state(), error: m.state().error === null ? null : 'set' }, { ...NO_STATE, count: 2, hash: h1, error: 'set', approvals: 'ok' });
  assert.equal(m.pending(), null);
  f.text = good;   // 改回原内容：错误清掉
  m.refresh();
  assert.deepEqual(m.state(), { ...NO_STATE, count: 2, hash: h1, approvals: 'ok' });
});

test('resolver: state carries the short hash of the pending file; deleting the file leaves it null; approving clears it', () => {
  const { f, io } = fakeIo(good);
  const m = resolverOf(io);
  assert.equal(m.state().pendingHash, contentHash(good));
  approveNow(m);
  assert.equal(m.state().pendingHash, null);
  f.text = null; m.refresh();
  assert.deepEqual([m.pending()?.hash, m.state().pending?.hash, m.state().pendingHash], [null, null, null]);
});

test('resolver: a pending change is identified by the full sha256; the short hash of the same text is refused', () => {
  const { io } = fakeIo(good);
  const m = resolverOf(io);
  const full = m.pending()?.hash ?? null;
  assert.match(full ?? '', /^sha256:[0-9a-f]{64}$/);
  assert.equal(full?.startsWith(contentHash(good)), true);        // 短哈希只是它的前 16 位
  assert.equal(m.approvePending(contentHash(good)), false);       // 前 16 位相同、但不是完整值：不批
  assert.equal(m.approvePending(`${full?.slice(0, -1)}${full?.endsWith('0') ? '1' : '0'}`), false);   // 末位不同也不批
  assert.equal(m.state().count, 0);
  assert.equal(m.approvePending(full), true);
  assert.equal(m.state().hash, contentHash(good));                // 批准记录里存的仍是短哈希
});

test('resolver: approving writes the approvals file, so state no longer says it was unreadable', () => {
  const file = storeFile();
  writeFileSync(file, '{broken');
  const m = createRulesResolver('/x/rules.json', ApprovalStore.open(file, () => {}), fakeIo(good).io);
  assert.equal(m.state().approvals, 'unreadable');
  approveNow(m);
  assert.equal(m.state().approvals, 'ok');
  assert.equal(inspectRules('/x/rules.json', file, fakeIo(good).io).approvals, 'ok');
});

test('resolver: a file broken from the start means an error, no rules and nothing pending', () => {
  const { io } = fakeIo('nope');
  const m = resolverOf(io);
  assert.equal(m.state().count, 0); assert.equal(m.state().hash, null); assert.notEqual(m.state().error, null); assert.equal(m.state().pending, null);
  assert.equal(m.pending(), null);
  assert.equal(m.resolve('x.example.com'), 'default');
});

test('resolver: deleting the file is a pending change (hash null); the approved rules and modes stay until a person approves', () => {
  const { f, io } = fakeIo(good);
  const m = resolverOf(io);
  approveNow(m);
  f.text = null;
  m.refresh();
  assert.equal(m.state().count, 2); assert.deepEqual(m.state().pending, { hash: null, tooLong: false });
  const baseHash = `sha256:${createHash('sha256').update(good, 'utf8').digest('hex')}`;   // 待批所基于的已批准文本的完整哈希（64 位）
  assert.deepEqual(m.pending(), { hash: null, baseHash, text: null, summary: ['规则文件被删了：所有规则失效'], tooLong: false });
  assert.equal(m.resolve('x.example.com'), 'readonly');       // 只看已批准的
  assert.equal(m.isLoginHost('sso.example.com', 'default'), true);
  assert.equal(m.approvePending('sha256:0000000000000000'), false);
  assert.equal(m.approvePending(null), true);
  assert.deepEqual(m.state(), { ...NO_STATE, approvals: 'ok' });
  assert.equal(m.resolve('x.example.com'), 'default');
  assert.equal(m.isLoginHost('sso.example.com', 'default'), false);
  m.refresh();
  assert.equal(m.pending(), null);                            // 文件还是没有：批准了「没有规则」
});

test('resolver: deleting the file when nothing was ever approved is not a change', () => {
  const { f, io } = fakeIo(null);
  const m = resolverOf(io);
  f.text = good; m.refresh(); f.text = null; m.refresh();
  assert.deepEqual(m.state(), NO_STATE);
});

test('resolver: not a regular file, too large, or unreadable is an error and keeps the approved rules', () => {
  const { f, io } = fakeIo(good);
  const m = resolverOf(io);
  approveNow(m);
  const reads = f.readCalls;
  f.isFile = false; m.refresh();
  assert.notEqual(m.state().error, null); assert.equal(f.readCalls, reads);
  assert.equal(m.resolve('x.example.com'), 'readonly');
  f.isFile = true; f.size = 256 * 1024 + 1; m.refresh();
  assert.notEqual(m.state().error, null); assert.equal(f.readCalls, reads);
  f.size = undefined; m.refresh();
  assert.equal(m.state().error, null);
  f.text = good + ' '; f.readThrows = true; m.refresh();
  assert.notEqual(m.state().error, null);
  assert.equal(m.state().count, 2);
});

test('resolver: a file that grows past the limit between stat and read is rejected', () => {
  const { f, io } = fakeIo(good);
  const m = resolverOf(io);
  f.text = good + ' '.repeat(256 * 1024); f.size = 10; m.refresh();
  assert.notEqual(m.state().error, null); assert.equal(m.state().pending, null);
});

test('resolver: approvals survive a restart through the store; a new resolver on the same store starts with them', () => {
  const file = storeFile();
  const { io } = fakeIo(good);
  const m1 = createRulesResolver('/x/rules.json', ApprovalStore.open(file, () => {}), io);
  approveNow(m1);
  const m2 = createRulesResolver('/x/rules.json', ApprovalStore.open(file, () => {}), io);
  assert.equal(m2.state().count, 2); assert.equal(m2.state().pending, null); assert.equal(m2.state().approvals, 'ok');
  assert.equal(m2.isLoginHost('sso.example.com', 'default'), true);
});

test('resolver: an unreadable approvals file at start means everything is pending again', () => {
  const file = storeFile();
  writeFileSync(file, '{broken');
  const { io } = fakeIo(good);
  const m = createRulesResolver('/x/rules.json', ApprovalStore.open(file, () => {}), io);
  assert.equal(m.state().approvals, 'unreadable'); assert.equal(m.state().count, 0); assert.notEqual(m.state().pending, null);
  assert.equal(m.isLoginHost('sso.example.com', 'default'), false);
});

test('resolver: an approved text whose hash does not match, or no longer parses, counts as never approved', () => {
  const file = storeFile();
  const s = ApprovalStore.open(file, () => {});
  s.update((r) => ({ ...r, rules: { hash: 'sha256:0000000000000000', text: good } }));
  const m1 = createRulesResolver('/x/rules.json', s, fakeIo(good).io);
  assert.equal(m1.state().approvals, 'unreadable'); assert.equal(m1.state().count, 0); assert.notEqual(m1.state().pending, null);
  assert.equal(m1.isLoginHost('sso.example.com', 'default'), false);
  const s2 = ApprovalStore.open(storeFile(), () => {});
  s2.update((r) => ({ ...r, rules: { hash: contentHash('{"version":2}'), text: '{"version":2}' } }));
  const m2 = createRulesResolver('/x/rules.json', s2, fakeIo(null).io);
  assert.equal(m2.state().approvals, 'unreadable'); assert.equal(m2.state().count, 0); assert.equal(m2.state().pending, null);
});

test('resolver: the approvals file deleted, corrupted or swapped for a symlink at run time never lowers what is approved', () => {
  const file = storeFile();
  const { io } = fakeIo(good);
  const m = createRulesResolver('/x/rules.json', ApprovalStore.open(file, () => {}), io);
  approveNow(m);
  rmSync(file);
  m.refresh();
  assert.equal(m.state().count, 2); assert.equal(m.state().approvalsChanged, true); assert.equal(m.state().pending, null);
  assert.equal(m.isLoginHost('sso.example.com', 'default'), true);
  writeFileSync(file, 'garbage');
  m.refresh();
  assert.equal(m.state().count, 2); assert.equal(m.state().approvalsChanged, true);
  rmSync(file); symlinkSync(file + '.elsewhere', file);
  m.refresh();
  assert.equal(m.state().count, 2); assert.equal(m.state().approvalsChanged, true);
  assert.equal(m.resolve('x.example.com'), 'readonly');
});

test('resolver: an invalid host fails closed to readonly in resolve, and is not a login host', () => {
  const m = resolverOf(fakeIo(null).io);
  assert.equal(m.resolve('a b'), 'readonly');
  assert.equal(m.resolve(''), 'readonly');
  assert.equal(m.resolve('evil.com/x'), 'readonly');
  assert.equal(m.ruleFor('a b'), null);
  assert.equal(m.isLoginHost('a b', 'default'), false);
});

// ---- 域名组（M2b） ----

const HASH = 'a'.repeat(64);
const GROUP_FILE = {
  version: 1,
  rules: [{ match: '*.example.com', mode: 'readonly' }],
  loginHosts: ['sso.example.org'],
  groups: [{
    name: 'admin',
    hosts: ['admin.example.com', 'api.example.com'],
    loginHosts: ['sso.example.org'],
    readPosts: [{ method: 'POST', url: 'https://api.example.com/v1/search' }],
    persistedQueries: [{ url: 'https://api.example.com/graphql', hashes: [HASH] }],
    logout: [{ url: 'https://admin.example.com/logout' }],
    identity: { selector: '[data-testid=tenant-name]', expect: 'Test Tenant' },
  }],
};
type Obj = Record<string, unknown>;
const withGroups = (...groups: Obj[]): string => JSON.stringify({ version: 1, rules: [], loginHosts: [], groups });
const grp = (over: Obj = {}): Obj => ({ name: 'a', hosts: ['a.example.com'], ...over });

describe('groups', () => {
  test('parses a group and finds it by host', () => {
    const r = parseRules(JSON.stringify(GROUP_FILE));
    const g = groupOf(r, 'admin.example.com');
    assert.equal(g.name, 'admin');
    assert.deepEqual(g.hosts, ['admin.example.com', 'api.example.com']);
    assert.deepEqual(g.readPosts, [{ method: 'POST', origin: 'https://api.example.com', path: ['v1', 'search'] }]);
    assert.deepEqual(g.persistedQueries, [{ endpoint: { method: 'POST', origin: 'https://api.example.com', path: ['graphql'] }, hashes: [HASH] }]);
    assert.deepEqual(g.logout, [{ method: '*', origin: 'https://admin.example.com', path: ['logout'] }]);
    assert.deepEqual(g.identity, { selector: '[data-testid=tenant-name]', expect: 'Test Tenant' });
    assert.equal(groupOf(r, 'API.example.com.').name, 'admin');
    const d = groupOf(r, 'other.example.com');
    assert.equal(d.name, 'default');
    assert.deepEqual(d.loginHosts, ['sso.example.org']);
    assert.deepEqual([d.hosts, d.readPosts, d.persistedQueries, d.logout, d.identity], [[], [], [], [], null]);
    assert.equal(groupOf(r, 'a b').name, 'default');   // 主机不合格：default 组
    assert.deepEqual(parseRules('{"version":1}').groups, []);
  });

  test('rejects bad groups', () => {
    const bad = (text: string, re?: RegExp): void => { assert.throws(() => parseRules(text), re === undefined ? { code: 'usage' } : { code: 'usage', message: re }, text.slice(0, 120)); };
    bad(withGroups(grp({ name: 'Default' })));
    bad(withGroups(grp({ name: 'default' })), /reserved/);
    bad(withGroups(grp({ name: 'Admin' })));
    bad(withGroups(grp({ name: '' })));
    bad(withGroups(grp({ name: 'a'.repeat(33) })));
    bad(withGroups(grp({ name: 'a b' })));
    bad(withGroups(grp({ name: 'admin' }), grp({ name: 'ADMIN', hosts: ['b.example.com'] })));   // 大写一律拒
    bad(withGroups(grp({ name: 'admin' }), grp({ name: 'admin', hosts: ['b.example.com'] })), /repeats an earlier group/);
    bad(withGroups(grp({ name: 'x' }), grp({ name: 'y' })), /also in another group/);                // 同一 hosts 写法在两个组
    bad(withGroups(grp({ name: 'x', hosts: ['*.example.com'] }), grp({ name: 'y', hosts: ['*.EXAMPLE.com.'] })), /also in another group/);
    bad(withGroups(grp({ name: 'x' }), grp({ name: 'y', hosts: ['b.example.com'], loginHosts: ['a.example.com'] })), /another group's hosts/);
    bad(withGroups(grp({ name: 'x', hosts: ['a.example.com'] }), grp({ name: 'y', hosts: ['b.example.com'], loginHosts: ['*.example.com'] })), /another group's hosts/);
    bad(withGroups(grp({ name: 'x', hosts: ['*.example.org'] }), grp({ name: 'y', hosts: ['b.example.com'], loginHosts: ['sso.example.org'] })), /another group's hosts/);
    bad(withGroups(grp({ name: 'x', hosts: ['a.example.com'] }), grp({ name: 'y', hosts: ['b.example.com'], loginHosts: ['a.example.com'] })), /host of another group/);   // 精确写法落在别组
    bad(withGroups(grp({ readPosts: [{ method: 'POST', url: 'https://other.example.net/x' }] })), /host must be in this group/);
    bad(withGroups(grp({ logout: [{ url: 'https://other.example.net/logout' }] })), /host must be in this group/);
    bad(withGroups(grp({ persistedQueries: [{ url: 'https://other.example.net/g', hashes: [HASH] }] })), /host must be in this group/);
    bad(withGroups(grp({ hosts: [] })), /must not be empty/);
    bad(withGroups({ name: 'a' }));
    bad(JSON.stringify({ version: 1, groups: Array.from({ length: 21 }, (_, i) => grp({ name: `g${i}`, hosts: [`h${i}.example.com`] })) }), /at most 20/);
    bad(withGroups(grp({ hosts: Array.from({ length: 51 }, (_, i) => `h${i}.example.com`) })));
    bad(withGroups(grp({ loginHosts: Array.from({ length: 51 }, (_, i) => `l${i}.example.org`) })));
    bad(withGroups(grp({ readPosts: Array.from({ length: 51 }, () => ({ method: 'POST', url: 'https://a.example.com/x' })) })));
    bad(withGroups(grp({ logout: Array.from({ length: 51 }, () => ({ url: 'https://a.example.com/x' })) })));
    bad(withGroups(grp({ persistedQueries: Array.from({ length: 21 }, (_, i) => ({ url: `https://a.example.com/g${i}`, hashes: [HASH] })) })), /at most 20/);
    bad(withGroups(grp({ persistedQueries: [
      { url: 'https://a.example.com/g1', hashes: Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0')) },
      { url: 'https://a.example.com/g2', hashes: Array.from({ length: 100 }, (_, i) => (i + 1000).toString(16).padStart(64, '0')) }] })), /at most 200 hashes/);
    bad(withGroups(grp({ persistedQueries: [{ url: 'https://a.example.com/g', hashes: [] }] })));
    bad(withGroups(grp({ persistedQueries: [{ url: 'https://a.example.com/g', hashes: ['A'.repeat(64)] }] })));
    bad(withGroups(grp({ persistedQueries: [{ url: 'https://a.example.com/g', hashes: ['abc'] }] })));
    bad(withGroups(grp({ persistedQueries: [{ url: 'https://a.example.com/g', hashes: [HASH, HASH] }] })));
    bad(withGroups(grp({ extra: 1 })), /unexpected key/);
    bad(withGroups(grp({ persistedQueries: [{ url: 'https://a.example.com/g', hashes: [HASH], method: 'GET' }] })), /unexpected key/);
    bad(withGroups(grp({ readPosts: [{ method: 'GET', url: 'https://a.example.com/x' }] })));
    bad(withGroups(grp({ readPosts: [{ url: 'https://a.example.com/x' }] })), /method is required/);
    bad('{"version":1,"groups":{}}', /groups must be an array/);
    bad(withGroups(grp({ identity: null })));
    // 合法的边界：每个上限刚好
    parseRules(JSON.stringify({ version: 1, groups: Array.from({ length: 20 }, (_, i) => grp({ name: `g${i}`, hosts: [`h${i}.example.com`] })) }));
    parseRules(withGroups(grp({ hosts: Array.from({ length: 50 }, (_, i) => `h${i}.example.com`), logout: Array.from({ length: 50 }, () => ({ url: 'https://h1.example.com/x' })) })));
  });

  test('an exact login host inside its own more specific group is fine even under another group\'s wildcard', () => {
    const r = parseRules(withGroups({ name: 'wide', hosts: ['*.example.com'] }, { name: 'sso', hosts: ['sso.example.com'], loginHosts: ['sso.example.com'] }));
    assert.equal(groupOf(r, 'sso.example.com').name, 'sso');
    assert.deepEqual(groupOf(r, 'sso.example.com').loginHosts, ['sso.example.com']);
    // 反过来：通配组把别组的精确主机当登录主机，仍然拒
    assert.throws(() => parseRules(withGroups({ name: 'wide', hosts: ['*.example.com'], loginHosts: ['sso.example.com'] }, { name: 'sso', hosts: ['sso.example.com'] })), { code: 'usage' });
  });

  test('two groups may share a login host that is in no group', () => {
    const r = parseRules(withGroups(grp({ name: 'x', loginHosts: ['sso.example.org'] }), grp({ name: 'y', hosts: ['b.example.com'], loginHosts: ['sso.example.org'] })));
    assert.equal(r.groups.length, 2);
  });

  test('endpoint patterns', () => {
    const ok = (u: string, m: Parameters<typeof parseEndpoint>[2]['methods'] = ['POST']) => parseEndpoint({ method: 'POST', url: u }, 'e', { methods: m });
    for (const u of ['https://a.example.com/x?y=1', 'https://a.example.com/x#f', 'https://u:p@a.example.com/x', 'https://u@a.example.com/x', 'ftp://a.example.com/x',
      'https://a.example.com/x*', 'https://a.example.com/*x/y', 'https://a.example.com/./x', 'https://a.example.com/../x', 'https://a.example.com/a/%2e%2E/x',
      'https://a.example.com/a%2Fb', 'https://a.example.com//x', '/v1/x', 'a.example.com/x', 'https://a.example.com/x y', 'https://a.example.com\\x', 'https://a.example.com/路径', '', 'https://']) {
      assert.throws(() => ok(u), { code: 'usage' }, u);
    }
    assert.throws(() => parseEndpoint({ method: 'GET', url: 'https://a.example.com/x' }, 'e', { methods: ['POST', 'PUT', 'PATCH', 'DELETE'] }), { code: 'usage' });
    assert.throws(() => parseEndpoint({ method: 'post', url: 'https://a.example.com/x' }, 'e', { methods: ['POST'] }), { code: 'usage' });
    assert.throws(() => parseEndpoint({ method: 'PUT', url: 'https://a.example.com/x' }, 'e', { methods: ['POST'] }), { code: 'usage' });
    assert.throws(() => parseEndpoint({ method: 'GET', url: 'https://a.example.com/x' }, 'e', { methods: 'any' }), { code: 'usage' });
    assert.throws(() => parseEndpoint({ url: 'https://a.example.com/x' }, 'e', { methods: ['POST'] }), { code: 'usage' });
    assert.throws(() => parseEndpoint({ method: 'POST', url: 'https://a.example.com/x', extra: 1 }, 'e', { methods: ['POST'] }), { code: 'usage' });
    assert.throws(() => parseEndpoint('https://a.example.com/x', 'e', { methods: 'any' }), { code: 'usage' });
    assert.deepEqual(parseEndpoint({ url: 'https://A.example.com:8443/logout/' }, 'e', { methods: 'any' }), { method: '*', origin: 'https://a.example.com:8443', path: ['logout', ''] });
    assert.deepEqual(ok('https://a.example.com'), { method: 'POST', origin: 'https://a.example.com', path: [''] });
    assert.deepEqual(ok('http://a.example.com:80/v1/*/search'), { method: 'POST', origin: 'http://a.example.com', path: ['v1', '*', 'search'] });

    const e = ok('https://api.example.com/v1/*/search');
    const hit = (u: string, m = 'POST'): boolean => matchEndpoint(e, m, u);
    assert.equal(hit('https://api.example.com/v1/a/search'), true);
    assert.equal(hit('https://API.example.com:443/v1/a/search'), true);   // 默认端口等价
    assert.equal(hit('https://api.example.com/v1/a/search', 'post'), true);
    assert.equal(hit('https://api.example.com/v1/a/search', 'PUT'), false);
    for (const u of ['https://api.example.com/v1/a/b/search', 'https://api.example.com/v1//search', 'https://api.example.com/v1/a%2Fb/search',
      'https://api.example.com/v1/a%2fb/search', 'https://api.example.com/v1/a%5Cb/search', 'https://api.example.com/v1/../search', 'https://api.example.com/v1/%2e%2e/search',
      'https://api.example.com/v1/%2E/search', 'https://api.example.com/v1/./search',
      'http://api.example.com/v1/a/search', 'https://api.example.com:8443/v1/a/search', 'https://api.example.com/v1/a/search?q=1',
      'https://api.example.com/v1/a/search?_method=DELETE', 'https://api.example.com/v1/a/search?', 'https://api.example.com/v1/a/search#x',
      'https://api.example.com/v1/a/search/', 'https://api.example.com/v1/a', 'https://other.example.com/v1/a/search', 'https://api.example.com.example.org/v1/a/search',
      'https://u:p@api.example.com/v1/a/search', 'https://api.example.com\\v1/a/search', 'https://api.example.com/v1/a/search ', 'not a url', '']) {
      assert.equal(hit(u), false, u);
    }
    assert.equal(hit('https://api.example.com/v1/a.b/search'), true);   // 普通的点放行，只有 `.`、`..` 和编码点不行
    // `*` 段是白名单：路径参数、编码、双重编码都不行
    for (const u of ['https://api.example.com/v1/..;/search', 'https://api.example.com/v1/.;/search', 'https://api.example.com/v1/a;x=1/search',
      'https://api.example.com/v1/%3B/search', 'https://api.example.com/v1/%3b/search', 'https://api.example.com/v1/%252e%252e/search',
      'https://api.example.com/v1/.hidden/search', 'https://api.example.com/v1/a%20b/search', 'https://api.example.com/v1/a,b/search']) {
      assert.equal(hit(u), false, u);
    }
    for (const u of ['https://api.example.com/v1/a/search', 'https://api.example.com/v1/A_b-c~1/search', 'https://api.example.com/v1/_x/search', 'https://api.example.com/v1/9/search']) {
      assert.equal(hit(u), true, u);
    }
    // 接口主机里不能有 `*`（永远不会匹配）
    for (const u of ['https://*.example.com/x', 'https://*.example.org:8443/x', 'https://*/x']) assert.throws(() => ok(u), { code: 'usage' }, u);
    // 方法 '*'：任何方法
    const any = parseEndpoint({ url: 'https://a.example.com/logout' }, 'e', { methods: 'any' });
    assert.equal(matchEndpoint(any, 'GET', 'https://a.example.com/logout'), true);
    assert.equal(matchEndpoint(any, 'POST', 'https://a.example.com/logout?next=/'), false);
    assert.equal(matchEndpoint(any, 'GET', 'https://a.example.com/logout/x'), false);
    // 字面段区分大小写、不做百分号解码
    const lit = ok('https://a.example.com/v1/Search');
    assert.equal(matchEndpoint(lit, 'POST', 'https://a.example.com/v1/search'), false);
    assert.equal(matchEndpoint(lit, 'POST', 'https://a.example.com/v1/%53earch'), false);
    assert.equal(matchEndpoint(lit, 'POST', 'https://a.example.com/v1/Search'), true);
  });

  test('wildcard group host prefers the more specific group', () => {
    const r = parseRules(withGroups(
      { name: 'wide', hosts: ['*.example.com'] },
      { name: 'mid', hosts: ['*.b.example.com'] },
      { name: 'exact', hosts: ['a.b.example.com'] }));
    assert.equal(groupOf(r, 'x.example.com').name, 'wide');
    assert.equal(groupOf(r, 'x.b.example.com').name, 'mid');
    assert.equal(groupOf(r, 'y.x.b.example.com').name, 'mid');
    assert.equal(groupOf(r, 'a.b.example.com').name, 'exact');
    assert.equal(groupOf(r, 'example.com').name, 'default');
    assert.equal(groupOf(r, 'evilexample.com').name, 'default');
    const r2 = parseRules(withGroups({ name: 'mid', hosts: ['*.b.example.com'] }, { name: 'wide', hosts: ['*.example.com'] }));   // 与写的顺序无关
    assert.equal(groupOf(r2, 'x.b.example.com').name, 'mid');
  });

  test('identity selector shapes', () => {
    const sel = (selector: string, expect = 'T'): string => withGroups(grp({ identity: { selector, expect } }));
    for (const bad of ['e12', 'f1e3', ' e12 ', 'text=x', 'css=a', 'text =x', '(//div)[1]', '((//div))[1]', 'h1=x', '*=x', 'a+b=c', 'css:light=a', ' text=x', 'role=button[name="x"]', 'a >> b', 'role:button', 'getByRole("button")', 'getByText("x")',
      'internal:role=button', '//div', '../x', '"text"', "'text'", '', 'a'.repeat(301), 'a\nb']) {
      assert.throws(() => parseRules(sel(bad)), { code: 'usage' }, JSON.stringify(bad));
    }
    for (const good of ['[data-testid=tenant-name]', 'header .tenant', '#tenant', 'a:hover', 'div > span', 'e12x', 'a'.repeat(300)]) {
      assert.deepEqual(parseRules(sel(good)).groups[0]!.identity, { selector: good, expect: 'T' }, good);
    }
    assert.throws(() => parseRules(sel('#t', '')), { code: 'usage' });
    assert.throws(() => parseRules(sel('#t', 'x'.repeat(201))), { code: 'usage' });
    assert.throws(() => parseRules(sel('#t', 'a\nb')), { code: 'usage' });
    assert.throws(() => parseRules(withGroups(grp({ identity: { selector: '#t', expect: 'x', script: '1' } }))), { code: 'usage' });
    parseRules(sel('#t', 'x'.repeat(200)));
  });

  test('two persistedQueries entries for the same endpoint in one group are a parse error that names the entry', () => {
    const pq = (...urls: string[]): string => withGroups(grp({ persistedQueries: urls.map((url, i) => ({ url, hashes: [String(i).repeat(64)] })) }));
    assert.throws(() => parseRules(pq('https://a.example.com/graphql', 'https://a.example.com/graphql')), (e: Error) => e.message.includes('persistedQueries[1].url repeats'));
    assert.throws(() => parseRules(pq('https://a.example.com/g/*', 'https://a.example.com/g/*')), { code: 'usage' });
    parseRules(pq('https://a.example.com/graphql', 'https://a.example.com/other'));   // 不同接口照常
  });

  test('the duplicate-endpoint reproduction: the pending file cannot be parsed, so only the approved rules apply and nothing says "no difference"', () => {
    const X = 'https://admin.example.com/graphql';
    const file = (...sets: Obj[]): string => JSON.stringify({ version: 1, rules: [], loginHosts: [], groups: [grp({ name: 'admin', hosts: ['admin.example.com'], persistedQueries: sets })] });
    const { f, io } = fakeIo(file({ url: X, hashes: ['1'.repeat(64)] }));
    const m = resolverOf(io);
    approveNow(m);
    f.text = file({ url: X, hashes: ['9'.repeat(64)] }, { url: X, hashes: ['1'.repeat(64)] });
    m.refresh();
    assert.equal(m.pending(), null);
    assert.match(m.state().error ?? '', /persistedQueries\[1\]\.url repeats/);
    assert.equal(m.group('admin')?.persistedQueries[0]?.hashes[0], '1'.repeat(64));
    assert.deepEqual(m.group('admin')?.persistedQueries.map((p) => p.hashes), [['1'.repeat(64)]]);
    assert.equal(inspectRules('/x/rules.json', storeFile(), io).summary.includes('规则文件内容变了，解析出来的规则没有差别'), false);
  });

  test('resolver: groups and isLoginHost are per group', () => {
    const io: Io = { stat: () => ({ isFile: true, size: 10 }), read: () => JSON.stringify(GROUP_FILE) };
    const m = resolverOf(io);
    assert.equal(m.groupOf('admin.example.com').name, 'default');   // 批准前，组不生效
    approveNow(m);
    assert.equal(m.groupOf('admin.example.com').name, 'admin');
    assert.equal(m.groupOf('other.example.com').name, 'default');
    assert.equal(m.group('admin')?.name, 'admin');
    assert.equal(m.group('default')?.name, 'default');
    assert.deepEqual(m.group('default')?.loginHosts, ['sso.example.org']);
    assert.equal(m.group('nope'), null);
    assert.equal(m.isLoginHost('sso.example.org', 'default'), true);
    assert.equal(m.isLoginHost('sso.example.org', 'admin'), true);
    assert.equal(m.isLoginHost('admin.example.com', 'admin'), false);   // 组的 hosts 不等于登录主机
    assert.equal(m.isLoginHost('sso.example.org', 'nope'), false);
    assert.equal(m.isLoginHost('a b', 'admin'), false);
  });
});

// ---- 批准快照的差异（M2b） ----

describe('pending summary', () => {
  const H2 = 'b'.repeat(64);
  const H3 = 'c'.repeat(64);
  const adminGroup = (over: Obj = {}): Obj => ({
    name: 'admin', hosts: ['admin.example.com'], loginHosts: ['sso.example.org'],
    readPosts: [{ method: 'POST', url: 'https://admin.example.com/v1/search' }],
    persistedQueries: [{ url: 'https://admin.example.com/graphql', hashes: [HASH] }],
    logout: [{ url: 'https://admin.example.com/logout' }],
    identity: { selector: '#tenant', expect: 'T' }, ...over,
  });
  const fileOf = (o: Obj): string => JSON.stringify({ version: 1, ...o });
  // 先批准 base，再把文件改成 next，返回 next 相对 base 的待批说明。
  function summaryOf(base: Obj, next: Obj | null): string[] {
    const { f, io } = fakeIo(fileOf(base));
    const m = resolverOf(io);
    approveNow(m);
    f.text = next === null ? null : fileOf(next);
    m.refresh();
    return m.pending()?.summary ?? [];
  }

  test('a readPost added to a group is listed first, as a relaxing line, before the tightening ones', () => {
    const lines = summaryOf(
      { rules: [{ match: 'app.example.com', mode: 'default' }], groups: [adminGroup()] },
      { rules: [{ match: 'app.example.com', mode: 'readonly' }], groups: [adminGroup({ readPosts: [
        { method: 'POST', url: 'https://admin.example.com/v1/search' }, { method: 'DELETE', url: 'https://admin.example.com/v1/items/*' }] })] });
    assert.deepEqual(lines, ['+ 读型 POST admin：DELETE https://admin.example.com/v1/items/*', '~ 规则 app.example.com：默认→只读']);
  });

  test('persisted queries: new endpoint and added hashes count as relaxing, removed hashes as tightening', () => {
    const base = { groups: [adminGroup()] };
    assert.deepEqual(summaryOf(base, { groups: [adminGroup({ persistedQueries: [
      { url: 'https://admin.example.com/graphql', hashes: [HASH, H2, H3] }, { url: 'https://admin.example.com/other', hashes: [H2, H3] }] })] }),
    ['+ 持久化查询 admin：https://admin.example.com/graphql（+2 个哈希）', '+ 持久化查询 admin：https://admin.example.com/other（+2 个哈希）']);
    assert.deepEqual(summaryOf(base, { groups: [adminGroup({ persistedQueries: [] })] }),
      ['- 持久化查询 admin：https://admin.example.com/graphql（-1 个哈希）']);
  });

  test('login hosts, logout, identity, group hosts and rules each get their line, relaxing ones first', () => {
    const base = {
      rules: [{ match: '*.example.com', mode: 'readonly' }, { match: 'old.example.com', mode: 'readonly' }, { match: 'keep.example.com', mode: 'default' }],
      loginHosts: ['sso.example.org'], groups: [adminGroup()],
    };
    const next = {
      rules: [{ match: '*.example.com', mode: 'readonly' }, { match: 'keep.example.com', mode: 'readonly' }, { match: 'new.example.com', mode: 'readonly' }, { match: 'carve.example.com', mode: 'default' }],
      loginHosts: ['sso.example.org', 'idp.example.org'],
      groups: [adminGroup({ loginHosts: [], logout: [], identity: { selector: '#t2', expect: 'T' }, hosts: ['admin.example.com', 'extra.example.com'] })],
    };
    const lines = summaryOf(base, next);
    const firstTightening = lines.findIndex((l) => ['- 登录主机', '~ 规则 keep', '+ 规则 new'].some((p) => l.startsWith(p)));
    const lastRelaxing = Math.max(...['- 登出 admin', '~ 身份探针', '+ 顶层登录主机', '~ 主机', '- 规则 old', '+ 规则 carve'].map((p) => lines.findIndex((l) => l.startsWith(p))));
    assert.ok(firstTightening > lastRelaxing, lines.join('\n'));
    assert.equal(lines.length, 9);
    for (const l of ['- 登出 admin：https://admin.example.com/logout', '~ 身份探针 admin', '+ 顶层登录主机：idp.example.org', '~ 主机 extra.example.com 从组 default 移到组 admin',
      '- 规则 old.example.com（只读）', '+ 规则 carve.example.com（默认，放宽：原为 只读）', '- 登录主机 admin：sso.example.org', '~ 规则 keep.example.com：默认→只读', '+ 规则 new.example.com（只读）']) {
      assert.ok(lines.includes(l), l);
    }
  });

  test('a new group lists what it grants, then the group itself; a removed group is a relaxing line and its hosts move to default', () => {
    assert.deepEqual(summaryOf({ rules: [] }, { groups: [adminGroup()] }), [
      '+ 读型 POST admin：POST https://admin.example.com/v1/search',
      '+ 持久化查询 admin：https://admin.example.com/graphql（+1 个哈希）',
      '+ 登录主机 admin：sso.example.org',
      '~ 身份探针 admin',
      '~ 主机 admin.example.com 从组 default 移到组 admin',
      '+ 登出 admin：https://admin.example.com/logout',
      '+ 组 admin',
    ]);
    assert.deepEqual(summaryOf({ groups: [adminGroup()] }, { rules: [] }), ['- 组 admin', '~ 主机 admin.example.com 从组 admin 移到组 default']);
    assert.deepEqual(summaryOf({ groups: [{ name: 'a', hosts: ['x.example.com'] }] }, { groups: [{ name: 'a', hosts: ['y.example.com'] }] }),
      ['~ 主机 y.example.com 从组 default 移到组 a', '~ 主机 x.example.com 从组 a 移到组 default']);
  });

  test('moving a host from one group to another is one line', () => {
    const two = (aHosts: string[], bHosts: string[]): Obj => ({ groups: [{ name: 'a', hosts: aHosts }, { name: 'b', hosts: bHosts }] });
    assert.deepEqual(summaryOf(two(['x.example.com', 'y.example.com'], ['z.example.com']), two(['y.example.com'], ['z.example.com', 'x.example.com'])),
      ['~ 主机 x.example.com 从组 a 移到组 b']);
  });

  test('a file that differs only in spelling says so; a deleted file is the single deletion line', () => {
    assert.deepEqual(summaryOf({ rules: [{ match: 'a.example.com', mode: 'readonly' }] }, { rules: [{ match: 'a.example.com', mode: 'readonly' }], loginHosts: [] }),
      ['规则文件内容变了，解析出来的规则没有差别']);
    assert.deepEqual(summaryOf({ rules: [{ match: 'a.example.com', mode: 'readonly' }] }, null), ['规则文件被删了：所有规则失效']);
  });

  // 终审 M-1：按字符判，不按行数。弹框正文 ≤ 1500 字符、每行 ≤ 200 字符；差异的正文留出框架（首尾两句）的余量，上限 1300。
  // 每条规则一行 `+ 规则 hN.example.com（只读）`：h0–h9 23 字符，之后 24 字符，行间一个换行：52 条 1289 字符，53 条 1314 字符。
  test('too long for a dialog is judged by characters: many short lines fit (52), 53 do not; one line over 200 characters does not fit either', () => {
    const rules = (n: number): Obj[] => Array.from({ length: n }, (_, i) => ({ match: `h${i}.example.com`, mode: 'readonly' }));
    for (const [n, tooLong] of [[12, false], [13, false], [30, false], [52, false], [53, true], [80, true]] as const) {
      const { f, io } = fakeIo(fileOf({ rules: [] }));
      const m = resolverOf(io);
      approveNow(m);
      f.text = fileOf({ rules: rules(n) }); m.refresh();
      assert.equal(m.pending()?.summary.length, n);
      assert.equal(m.pending()?.tooLong, tooLong, String(n));
      assert.equal(m.state().pending?.tooLong, tooLong, String(n));
    }
    const { f, io } = fakeIo(fileOf({ rules: [] }));
    const m = resolverOf(io);
    approveNow(m);
    f.text = fileOf({ rules: [{ match: `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.example.com`, mode: 'readonly' }] }); m.refresh();
    assert.ok((m.pending()?.summary[0] ?? '').length > 200);
    assert.equal(m.pending()?.tooLong, true, 'a single line over 200 characters');
  });

  test('inspectRules reads the files itself: pending, approved, unreadable approvals', () => {
    const { io } = fakeIo(good);
    const file = storeFile();
    const before = inspectRules('/x/rules.json', file, io);
    assert.equal(before.pending, true); assert.equal(before.approvals, 'absent'); assert.equal(before.approvedCount, 0);
    assert.match(before.hash ?? '', /^sha256:[0-9a-f]{16}$/);
    assert.ok(before.summary.length > 0);
    approveNow(createRulesResolver('/x/rules.json', ApprovalStore.open(file, () => {}), io));
    const after = inspectRules('/x/rules.json', file, io);
    assert.deepEqual([after.pending, after.approvals, after.approvedCount, after.summary], [false, 'ok', 2, []]);
    writeFileSync(file, 'garbage');
    const bad = inspectRules('/x/rules.json', file, io);
    assert.deepEqual([bad.pending, bad.approvals, bad.approvedCount], [true, 'unreadable', 0]);
    assert.equal(inspectRules('/x/rules.json', file, fakeIo('nope').io).pending, false);   // 文件有错：不算待批
  });
});

test('resolver: group() and groupOf() hand out frozen objects of the approved snapshot; writing to them throws and changes nothing, also for the default and the empty snapshot', () => {
  const { io } = fakeIo(JSON.stringify(GROUP_FILE));
  const m = resolverOf(io);
  const empty = m.group('default')!;                                    // 还没有批准：空快照
  assert.throws(() => { empty.loginHosts.push('x.example.org'); }, TypeError);
  assert.throws(() => { empty.hosts.push('x.example.org'); }, TypeError);
  approveNow(m);
  const admin = m.group('admin')!;
  assert.deepEqual(admin.hosts, ['admin.example.com', 'api.example.com']);
  assert.throws(() => { admin.hosts.push('evil.example.com'); }, TypeError);
  assert.throws(() => { admin.hosts.length = 0; }, TypeError);
  assert.throws(() => { admin.loginHosts[0] = 'evil.example.org'; }, TypeError);
  assert.throws(() => { (admin as { name: string }).name = 'other'; }, TypeError);
  assert.throws(() => { admin.readPosts.pop(); }, TypeError);
  assert.throws(() => { if (admin.identity !== null) admin.identity.expect = 'Other'; }, TypeError);
  assert.throws(() => { m.groupOf('admin.example.com').hosts.push('evil.example.com'); }, TypeError);
  assert.throws(() => { m.group('default')!.loginHosts.push('evil.example.org'); }, TypeError);
  assert.throws(() => { m.groupOf('nothing.example.net').loginHosts.push('evil.example.org'); }, TypeError);
  assert.deepEqual([m.group('admin')?.hosts, m.isLoginHost('evil.example.org', 'admin'), m.isLoginHost('evil.example.org', 'default'), m.groupOf('evil.example.com').name],
    [['admin.example.com', 'api.example.com'], false, false, 'default']);
});

// ---- 登录前问一句模式：isListed、hostModes 和规则的先后（M2b 任务 11） ----

const LISTED_FILE = { version: 1, rules: [{ match: 'ruled.example.com', mode: 'default' }, { match: '*.wild.example.com', mode: 'readonly' }], loginHosts: ['top-sso.example.com'],
  groups: [{ name: 'g', hosts: ['grouped.example.com'], loginHosts: ['group-sso.example.com'] }] };

function chooseNow(store: ApprovalStore, host: string, mode: 'default' | 'readonly' | 'deny'): void {
  store.update((r) => { r.hostModes[host] = mode; return r; });
}

test('isListed: an approved rule, a stored host choice, a group host, a group loginHost and a top-level loginHost all count; anything else, a pending-only rule and a bad host do not', () => {
  const { f, io } = fakeIo(JSON.stringify(LISTED_FILE));
  const store = newStore();
  const m = resolverOf(io, store);
  for (const h of ['ruled.example.com', 'x.wild.example.com', 'top-sso.example.com', 'grouped.example.com', 'group-sso.example.com', 'chosen.example.com']) assert.equal(m.isListed(h), false, `${h} before approval`);
  approveNow(m);
  chooseNow(store, 'chosen.example.com', 'readonly');
  for (const h of ['ruled.example.com', 'RULED.example.com.', 'x.wild.example.com', 'top-sso.example.com', 'grouped.example.com', 'group-sso.example.com', 'chosen.example.com', 'chosen.example.com:8443']) assert.equal(m.isListed(h), true, h);
  for (const h of ['other.example.com', 'wild.example.com', 'evilruled.example.com', 'ruled.example.com.evil.org', '', 'a b', 'a/b', '[::1]']) assert.equal(m.isListed(h), false, JSON.stringify(h));
  f.text = JSON.stringify({ ...LISTED_FILE, rules: [...LISTED_FILE.rules, { match: 'pending.example.com', mode: 'readonly' }] });
  m.refresh();
  assert.equal(m.isListed('pending.example.com'), false, 'a rule that is only pending does not list the host');
});

test('resolver: the stored host choice applies to an unlisted host only, and an approved rule always wins over it (both directions)', () => {
  const { io } = fakeIo(JSON.stringify({ version: 1, rules: [{ match: 'ro.example.com', mode: 'readonly' }, { match: 'rw.example.com', mode: 'default' }] }));
  const store = newStore();
  const m = resolverOf(io, store);
  approveNow(m);
  chooseNow(store, 'ro.example.com', 'default');
  chooseNow(store, 'rw.example.com', 'readonly');
  chooseNow(store, 'free.example.com', 'readonly');
  assert.equal(m.resolve('ro.example.com'), 'readonly', 'a "default" choice does not relax an approved read-only rule');
  assert.equal(m.resolve('rw.example.com'), 'default', 'a "readonly" choice does not override an approved default rule');
  assert.equal(m.ruleFor('rw.example.com'), 'default');
  assert.equal(m.hostChoice('rw.example.com'), null);
  assert.equal(m.resolve('free.example.com'), 'readonly');
  assert.equal(m.resolve('FREE.example.com.'), 'readonly');
  assert.equal(m.ruleFor('free.example.com'), 'readonly');
  assert.equal(m.hostChoice('free.example.com'), 'readonly');
  assert.equal(m.resolve('www.free.example.com'), 'default', 'exact host only: a choice for free.example.com is not a wildcard');
  assert.equal(m.resolve('other.example.org'), 'default');
  assert.equal(m.hostChoice('other.example.org'), null);
});

test('resolver: with a rules change pending, the stricter wins over the stored choice too, and a pending relaxation does not lift a stored read-only choice', () => {
  const { f, io } = fakeIo(null);
  const store = newStore();
  const m = resolverOf(io, store);
  chooseNow(store, 'chosen-ro.example.com', 'readonly');
  chooseNow(store, 'chosen-rw.example.com', 'default');
  f.text = JSON.stringify({ version: 1, rules: [{ match: 'chosen-rw.example.com', mode: 'readonly' }, { match: 'chosen-ro.example.com', mode: 'default' }] });
  m.refresh();
  assert.equal(m.resolve('chosen-rw.example.com'), 'readonly', 'a pending tightening is in force at once');
  assert.equal(m.resolve('chosen-ro.example.com'), 'readonly', 'a pending relaxation waits for approval; the stored choice stays');
  assert.equal(m.hostChoice('chosen-ro.example.com'), 'readonly');
  approveNow(m);
  assert.equal(m.resolve('chosen-ro.example.com'), 'default', 'once approved the rule is in charge');
  assert.equal(m.hostChoice('chosen-ro.example.com'), null);
});

test('resolver: a host that cannot be normalized is read-only, unlisted and has no choice (fail closed: the login asks)', () => {
  const { io } = fakeIo(null);
  const m = resolverOf(io);
  for (const bad of ['', 'a b', 'a/b', 'a@b']) {
    assert.equal(m.resolve(bad), 'readonly', JSON.stringify(bad));
    assert.equal(m.isListed(bad), false);
    assert.equal(m.hostChoice(bad), null);
    assert.equal(m.ruleFor(bad), null);
  }
});

test('resolver: a stored choice is read live from the store, and a key such as __proto__ or constructor is not an inherited property', () => {
  const { io } = fakeIo(null);
  const store = newStore();
  const m = resolverOf(io, store);
  assert.equal(m.resolve('later.example.com'), 'default');
  chooseNow(store, 'later.example.com', 'readonly');
  assert.equal(m.resolve('later.example.com'), 'readonly');
  for (const h of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(m.isListed(h), false, h);
    assert.equal(m.hostChoice(h), null, h);
    assert.equal(m.resolve(h), 'default', h);
  }
});

// ---- deny（不允许）：规则、更严合并、差异、groupHasDeny（M3 任务 1） ----

const rulesFile = (rules: { match: string; mode: string }[], groups: Obj[] = []): string => JSON.stringify({ version: 1, rules, groups });

test('STRICTNESS orders default < readonly < deny', () => {
  assert.deepEqual(STRICTNESS, { default: 0, readonly: 1, deny: 2 });
});

test('parses deny rules and resolves them to denied', () => {
  const { io } = fakeIo(rulesFile([{ match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'deny' }]));
  const m = resolverOf(io);
  approveNow(m);
  assert.equal(m.resolve('app.example.com'), 'denied');
  assert.equal(m.resolve('b.example.com'), 'readonly');
  assert.equal(m.ruleFor('APP.example.com.'), 'deny');
  assert.equal(m.resolve('APP.example.com.'), 'denied');
  assert.equal(m.ruleFor('b.example.com'), 'readonly');
  assert.equal(m.isListed('app.example.com'), true);
  assert.equal(m.state().count, 2);
});

test('a wildcard deny loses to a more specific default rule, and a specific deny beats a wider readonly', () => {
  const { io } = fakeIo(rulesFile([{ match: '*.example.com', mode: 'deny' }, { match: 'ok.example.com', mode: 'default' }]));
  const m = resolverOf(io);
  approveNow(m);
  assert.equal(m.resolve('ok.example.com'), 'default');
  assert.equal(m.ruleFor('ok.example.com'), 'default');
  assert.equal(m.resolve('x.example.com'), 'denied');
  assert.equal(m.resolve('a.b.example.com'), 'denied');
  assert.equal(m.resolve('example.com'), 'default');
  const { io: io2 } = fakeIo(rulesFile([{ match: '*.example.com', mode: 'readonly' }, { match: '*.prod.example.com', mode: 'deny' }, { match: 'web.prod.example.com', mode: 'readonly' }]));
  const m2 = resolverOf(io2);
  approveNow(m2);
  assert.equal(m2.resolve('x.example.com'), 'readonly');
  assert.equal(m2.resolve('api.prod.example.com'), 'denied');
  assert.equal(m2.resolve('web.prod.example.com'), 'readonly');
});

test('a pending deny is in force at once; a pending relax from deny waits', () => {
  const ro = rulesFile([{ match: 'app.example.com', mode: 'readonly' }]);
  const deny = rulesFile([{ match: 'app.example.com', mode: 'deny' }]);
  // 已批准只读，待批改成 deny：立刻 denied
  const a = fakeIo(ro);
  const m = resolverOf(a.io);
  approveNow(m);
  assert.equal(m.resolve('app.example.com'), 'readonly');
  a.f.text = deny; m.refresh();
  assert.equal(m.resolve('app.example.com'), 'denied');
  assert.equal(m.ruleFor('app.example.com'), 'deny');
  // 已批准 deny，待批改成只读：仍是 denied，批准后才放宽
  const b = fakeIo(deny);
  const n = resolverOf(b.io);
  approveNow(n);
  b.f.text = ro; n.refresh();
  assert.equal(n.resolve('app.example.com'), 'denied');
  assert.deepEqual(n.pending()?.summary, ['~ 规则 app.example.com：不允许→只读']);
  approveNow(n);
  assert.equal(n.resolve('app.example.com'), 'readonly');
  // 已批准 deny，待批删文件：仍按已批准的
  b.f.text = deny; n.refresh();
  approveNow(n);
  assert.equal(n.resolve('app.example.com'), 'denied');
  b.f.text = null; n.refresh();
  assert.equal(n.resolve('app.example.com'), 'denied');
  // 已批准 deny，待批把它换成别的默认：仍 denied
  b.f.text = rulesFile([{ match: 'app.example.com', mode: 'default' }]); n.refresh();
  assert.equal(n.resolve('app.example.com'), 'denied');
  // 已批准宽泛的 readonly，待批文件里更具体的 deny 立刻生效；已批准宽泛 deny，待批里更具体的 default 要等批准
  const c = fakeIo(rulesFile([{ match: '*.example.com', mode: 'readonly' }]));
  const p = resolverOf(c.io);
  approveNow(p);
  c.f.text = rulesFile([{ match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'deny' }]); p.refresh();
  assert.equal(p.resolve('app.example.com'), 'denied');
  assert.equal(p.resolve('other.example.com'), 'readonly');
  const d = fakeIo(rulesFile([{ match: '*.example.com', mode: 'deny' }]));
  const q = resolverOf(d.io);
  approveNow(q);
  d.f.text = rulesFile([{ match: '*.example.com', mode: 'deny' }, { match: 'app.example.com', mode: 'default' }]); q.refresh();
  assert.equal(q.resolve('app.example.com'), 'denied');
  approveNow(q);
  assert.equal(q.resolve('app.example.com'), 'default');
});

test('hostModes can hold deny (the two-step login box): it resolves to denied with reason host-choice, never touches groups, and an approved rule still wins over it', () => {
  const { io } = fakeIo(JSON.stringify({ version: 1, rules: [{ match: 'ruled.example.com', mode: 'default' }, { match: 'ro.example.com', mode: 'readonly' }],
    groups: [{ name: 'g', hosts: ['grouped.example.com'] }] }));
  const store = newStore();
  const m = resolverOf(io, store);
  approveNow(m);
  chooseNow(store, 'picked.example.com', 'deny');
  chooseNow(store, 'free.example.com', 'default');
  chooseNow(store, 'ruled.example.com', 'deny');
  chooseNow(store, 'ro.example.com', 'deny');
  assert.equal(m.resolve('picked.example.com'), 'denied');
  assert.equal(m.resolve('PICKED.example.com.'), 'denied');
  assert.equal(m.ruleFor('picked.example.com'), 'deny');
  assert.equal(m.hostChoice('picked.example.com'), 'deny');
  assert.equal(m.isListed('picked.example.com'), true, 'a stored choice counts as listed, so it is never asked about again');
  assert.equal(m.resolve('www.picked.example.com'), 'default', 'exact host only');
  assert.equal(m.resolve('free.example.com'), 'default');
  assert.equal(m.resolve('ruled.example.com'), 'default', 'the approved default rule beats the stored deny');
  assert.equal(m.hostChoice('ruled.example.com'), null);
  assert.equal(m.resolve('ro.example.com'), 'readonly');
  assert.equal(m.groupHasDeny('g'), false, 'hostModes hosts are by definition not in any group, and groupHasDeny only looks at rules');
});

// 待批的规则只能收紧：不能把登录时选的「不允许」降成只读 / 默认（评审实测过的漏洞）。
test('a stored deny host choice stays denied under a pending read-only or default rule (exact and wildcard); a pending deny keeps it denied and takes the reason', () => {
  const rules = (extra: object[]) => JSON.stringify({ version: 1, rules: [{ match: 'other.example.org', mode: 'default' }, ...extra] });
  const { f, io } = fakeIo(rules([]));
  const store = newStore();
  const m = resolverOf(io, store);
  approveNow(m);
  chooseNow(store, 'picked.example.com', 'deny');
  const check = (extra: object[], want: { mode: string; rule: string; choice: string | null }): void => {
    f.text = rules(extra);
    m.refresh();
    assert.ok(m.pending() !== null || extra.length === 0);
    assert.deepEqual([m.resolve('picked.example.com'), m.ruleFor('picked.example.com'), m.hostChoice('picked.example.com')], [want.mode, want.rule, want.choice], JSON.stringify(extra));
  };
  check([], { mode: 'denied', rule: 'deny', choice: 'deny' });
  check([{ match: 'picked.example.com', mode: 'readonly' }], { mode: 'denied', rule: 'deny', choice: 'deny' });
  check([{ match: '*.example.com', mode: 'readonly' }], { mode: 'denied', rule: 'deny', choice: 'deny' });
  check([{ match: 'picked.example.com', mode: 'default' }], { mode: 'denied', rule: 'deny', choice: 'deny' });
  check([{ match: '*.example.com', mode: 'default' }], { mode: 'denied', rule: 'deny', choice: 'deny' });
  check([{ match: 'picked.example.com', mode: 'deny' }], { mode: 'denied', rule: 'deny', choice: null });   // 待批的 deny 持平：算规则
  // 对照：登录时选的是默认 / 只读，待批的更严规则照旧立刻生效
  chooseNow(store, 'free.example.com', 'default');
  f.text = rules([{ match: 'free.example.com', mode: 'readonly' }]);
  m.refresh();
  assert.deepEqual([m.resolve('free.example.com'), m.hostChoice('free.example.com')], ['readonly', null]);
});

test('once a rule that relaxes a stored deny is approved, the approved rule wins (a wrong choice can be corrected by a rule)', () => {
  const { f, io } = fakeIo(JSON.stringify({ version: 1, rules: [] }));
  const store = newStore();
  const m = resolverOf(io, store);
  approveNow(m);
  chooseNow(store, 'picked.example.com', 'deny');
  f.text = JSON.stringify({ version: 1, rules: [{ match: 'picked.example.com', mode: 'readonly' }] });
  m.refresh();
  assert.equal(m.resolve('picked.example.com'), 'denied');
  approveNow(m);
  assert.deepEqual([m.resolve('picked.example.com'), m.hostChoice('picked.example.com')], ['readonly', null]);
});

describe('a rule that relaxes a stored deny host choice is listed as a relaxation', () => {
  function summaryWith(choices: string[], next: object[]): string[] {
    const { f, io } = fakeIo(JSON.stringify({ version: 1, rules: [{ match: 'other.example.org', mode: 'default' }] }));
    const store = newStore();
    const m = resolverOf(io, store);
    approveNow(m);
    for (const h of choices) chooseNow(store, h, 'deny');
    f.text = JSON.stringify({ version: 1, rules: [{ match: 'other.example.org', mode: 'default' }, ...next] });
    m.refresh();
    return m.pending()?.summary ?? [];
  }

  test('an exact rule: one relax line for the host (before the tightening line of the rule itself)', () => {
    assert.deepEqual(summaryWith(['picked.example.com'], [{ match: 'picked.example.com', mode: 'readonly' }]),
      ['~ 登录时选的不允许 picked.example.com → 只读（规则 picked.example.com）', '+ 规则 picked.example.com（只读）']);
  });

  test('a wildcard rule: one line per affected host, with the rule that hits it; default shows as 默认; unaffected hosts and deny rules add nothing', () => {
    const lines = summaryWith(['a.example.com', 'b.example.com', 'c.example.net'], [{ match: '*.example.com', mode: 'default' }]);
    assert.deepEqual(lines, ['+ 规则 *.example.com（默认）', '~ 登录时选的不允许 a.example.com → 默认（规则 *.example.com）', '~ 登录时选的不允许 b.example.com → 默认（规则 *.example.com）']);
    assert.deepEqual(summaryWith(['a.example.com'], [{ match: '*.example.com', mode: 'deny' }]), ['+ 规则 *.example.com（不允许）']);
  });

  test('a host the approved rules already cover is not listed again (the rule line classifies itself)', () => {
    const { f, io } = fakeIo(JSON.stringify({ version: 1, rules: [{ match: '*.example.com', mode: 'readonly' }] }));
    const store = newStore();
    const m = resolverOf(io, store);
    approveNow(m);
    chooseNow(store, 'a.example.com', 'deny');
    f.text = JSON.stringify({ version: 1, rules: [{ match: '*.example.com', mode: 'readonly' }, { match: 'a.example.com', mode: 'default' }] });
    m.refresh();
    assert.deepEqual(m.pending()?.summary, ['+ 规则 a.example.com（默认，放宽：原为 只读）']);
  });
});

describe('a new rule that is looser than what the approved rules say for its hosts says so', () => {
  function summary(base: { match: string; mode: string }[], next: { match: string; mode: string }[], hostModes: Record<string, string> = {}): string[] {
    const { f, io } = fakeIo(rulesFile(base));
    const store = newStore();
    const m = resolverOf(io, store);
    approveNow(m);
    for (const [h, mode] of Object.entries(hostModes)) chooseNow(store, h, mode as 'deny');
    f.text = rulesFile(next);
    m.refresh();
    return m.pending()?.summary ?? [];
  }

  test('a readonly rule inside an approved deny wildcard is a relaxation, in the relaxing part, with the old mode named', () => {
    assert.deepEqual(summary([{ match: '*.example.com', mode: 'deny' }], [{ match: '*.example.com', mode: 'deny' }, { match: 'app.example.com', mode: 'readonly' }]),
      ['+ 规则 app.example.com（只读，放宽：原为 不允许）']);
  });

  test('the relaxing line comes before the tightening ones; a wildcard rule is judged on the hosts under it', () => {
    const lines = summary([{ match: '*.example.com', mode: 'deny' }], [{ match: '*.example.com', mode: 'deny' }, { match: 'x.example.org', mode: 'deny' }, { match: '*.sub.example.com', mode: 'default' }]);
    assert.deepEqual(lines, ['+ 规则 *.sub.example.com（默认，放宽：原为 不允许）', '+ 规则 x.example.org（不允许）']);
  });

  test('a new rule that is not looser than the old mode of its hosts keeps its plain line', () => {
    assert.deepEqual(summary([{ match: '*.example.com', mode: 'readonly' }], [{ match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'deny' }]), ['+ 规则 app.example.com（不允许）']);
    assert.deepEqual(summary([{ match: '*.example.com', mode: 'readonly' }], [{ match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'readonly' }]), ['+ 规则 app.example.com（只读）']);
    assert.deepEqual(summary([{ match: 'other.example.org', mode: 'default' }], [{ match: 'other.example.org', mode: 'default' }, { match: 'app.example.com', mode: 'default' }]), ['+ 规则 app.example.com（默认）']);
  });

  test('a stored read-only login choice that a new rule loosens gets the same line format as a deny one', () => {
    const lines = summary([{ match: 'other.example.org', mode: 'default' }], [{ match: 'other.example.org', mode: 'default' }, { match: 'app.example.com', mode: 'default' }], { 'app.example.com': 'readonly' });
    assert.ok(lines.includes('~ 登录时选的只读 app.example.com → 默认（规则 app.example.com）'), lines.join('\n'));
  });

  test('a stored read-only choice is not listed when the new rule is as strict, stricter, or the approved rules already cover the host', () => {
    assert.deepEqual(summary([{ match: 'other.example.org', mode: 'default' }], [{ match: 'other.example.org', mode: 'default' }, { match: 'app.example.com', mode: 'readonly' }], { 'app.example.com': 'readonly' }), ['+ 规则 app.example.com（只读）']);
    assert.deepEqual(summary([{ match: 'other.example.org', mode: 'default' }], [{ match: 'other.example.org', mode: 'default' }, { match: 'app.example.com', mode: 'deny' }], { 'app.example.com': 'readonly' }), ['+ 规则 app.example.com（不允许）']);
  });
});

describe('deny in the pending summary', () => {
  function summary(base: { match: string; mode: string }[], next: { match: string; mode: string }[] | null): string[] {
    const { f, io } = fakeIo(rulesFile(base));
    const m = resolverOf(io);
    approveNow(m);
    f.text = next === null ? null : rulesFile(next);
    m.refresh();
    return m.pending()?.summary ?? [];
  }

  test('the diff lists deny→readonly as relaxing and readonly→deny as tightening', () => {
    const lines = summary(
      [{ match: 'app.example.com', mode: 'deny' }, { match: 'api.example.com', mode: 'readonly' }],
      [{ match: 'app.example.com', mode: 'readonly' }, { match: 'api.example.com', mode: 'deny' }, { match: 'x.example.com', mode: 'deny' }]);
    assert.deepEqual(lines, ['~ 规则 app.example.com：不允许→只读', '~ 规则 api.example.com：只读→不允许', '+ 规则 x.example.com（不允许）']);
  });

  test('removing a deny rule is relaxing, and so is turning it into default; a new deny rule is tightening', () => {
    assert.deepEqual(summary([{ match: 'a.example.com', mode: 'deny' }, { match: 'b.example.com', mode: 'readonly' }], [{ match: 'b.example.com', mode: 'deny' }]),
      ['- 规则 a.example.com（不允许）', '~ 规则 b.example.com：只读→不允许']);
    assert.deepEqual(summary([{ match: 'a.example.com', mode: 'deny' }, { match: 'z.example.com', mode: 'readonly' }], [{ match: 'a.example.com', mode: 'default' }, { match: 'z.example.com', mode: 'readonly' }, { match: 'n.example.com', mode: 'deny' }]),
      ['~ 规则 a.example.com：不允许→默认', '+ 规则 n.example.com（不允许）']);
  });
});

describe('groupHasDeny', () => {
  const prod = { name: 'prod', hosts: ['*.prod.example.com'] };
  const stage = { name: 'stage', hosts: ['stage.example.net'] };
  function resolverFor(rules: { match: string; mode: string }[]): { m: ModeResolver; f: ReturnType<typeof fakeIo>['f'] } {
    const { f, io } = fakeIo(rulesFile(rules, [prod, stage]));
    const m = resolverOf(io);
    approveNow(m);
    return { m, f };
  }

  test('a deny rule that overlaps a host pattern of the group counts: more specific, identical, or wider', () => {
    assert.equal(resolverFor([{ match: 'api.prod.example.com', mode: 'deny' }]).m.groupHasDeny('prod'), true);
    assert.equal(resolverFor([{ match: '*.prod.example.com', mode: 'deny' }]).m.groupHasDeny('prod'), true);
    assert.equal(resolverFor([{ match: '*.example.com', mode: 'deny' }]).m.groupHasDeny('prod'), true);
    assert.equal(resolverFor([{ match: '*.deep.prod.example.com', mode: 'deny' }]).m.groupHasDeny('prod'), true);
    assert.equal(resolverFor([{ match: 'stage.example.net', mode: 'deny' }]).m.groupHasDeny('stage'), true);
    assert.equal(resolverFor([{ match: '*.example.net', mode: 'deny' }]).m.groupHasDeny('stage'), true);
  });

  test('no overlapping deny rule means false; default, unknown and rules of other kinds are false', () => {
    const { m } = resolverFor([{ match: 'api.prod.example.com', mode: 'deny' }, { match: '*.other.example.org', mode: 'deny' }, { match: 'stage.example.net', mode: 'readonly' }]);
    assert.equal(m.groupHasDeny('prod'), true);
    assert.equal(m.groupHasDeny('stage'), false);
    assert.equal(m.groupHasDeny('default'), false);
    assert.equal(m.groupHasDeny('nope'), false);
    assert.equal(resolverFor([{ match: '*.example.com', mode: 'readonly' }]).m.groupHasDeny('prod'), false);
    assert.equal(resolverFor([{ match: 'prod.example.com', mode: 'deny' }]).m.groupHasDeny('prod'), false, 'the apex is not under *.prod.example.com');
    assert.equal(resolverFor([{ match: 'evilprod.example.com', mode: 'deny' }]).m.groupHasDeny('prod'), false);
  });

  test('a deny that a more specific default or readonly rule covers completely does not count; a partial cover still does', () => {
    assert.equal(resolverFor([{ match: '*.example.com', mode: 'deny' }, { match: '*.prod.example.com', mode: 'readonly' }]).m.groupHasDeny('prod'), false);
    assert.equal(resolverFor([{ match: '*.example.com', mode: 'deny' }, { match: '*.prod.example.com', mode: 'default' }]).m.groupHasDeny('prod'), false);
    assert.equal(resolverFor([{ match: '*.example.com', mode: 'deny' }, { match: '*.eu.prod.example.com', mode: 'default' }]).m.groupHasDeny('prod'), true);
    assert.equal(resolverFor([{ match: '*.example.com', mode: 'deny' }, { match: 'a.prod.example.com', mode: 'default' }]).m.groupHasDeny('prod'), true);
    assert.equal(resolverFor([{ match: '*.example.net', mode: 'deny' }, { match: 'stage.example.net', mode: 'default' }]).m.groupHasDeny('stage'), false);
  });

  test('a pending deny counts at once, a pending relax from deny does not lift it, and only approved groups are used', () => {
    const { m, f } = resolverFor([{ match: '*.prod.example.com', mode: 'readonly' }]);
    assert.equal(m.groupHasDeny('prod'), false);
    f.text = rulesFile([{ match: '*.prod.example.com', mode: 'deny' }], [prod, stage]); m.refresh();
    assert.equal(m.groupHasDeny('prod'), true);
    approveNow(m);
    f.text = rulesFile([{ match: '*.prod.example.com', mode: 'readonly' }], [prod, stage]); m.refresh();
    assert.equal(m.groupHasDeny('prod'), true, 'waits for approval');
    approveNow(m);
    assert.equal(m.groupHasDeny('prod'), false);
    f.text = rulesFile([{ match: 'x.new.example.net', mode: 'deny' }], [prod, stage, { name: 'fresh', hosts: ['*.new.example.net'] }]); m.refresh();
    assert.equal(m.groupHasDeny('fresh'), false, 'a group that is only pending is not known yet');
  });
});
