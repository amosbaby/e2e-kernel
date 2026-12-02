import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { KernelLog, listenerErrorLogger, startKernel } from '../../src/kernel/server.ts';
import { recordLogin } from '../../src/kernel/profiles.ts';
import { SessionManager } from '../../src/kernel/sessions.ts';
import type { KernelHandle, KernelOptions, StatusResult } from '../../src/kernel/server.ts';
import { call } from '../../src/shared/client.ts';
import { E2kError } from '../../src/shared/errors.ts';
import type { Home } from '../../src/shared/paths.ts';
import type { CloseResult, OpenResult, StepResult } from '../../src/shared/protocol.ts';
import { isSensitiveKey } from '../../src/shared/redact.ts';
import { FakeDriver } from '../support/fake-driver.ts';
import type { FakePageSpec } from '../support/fake-driver.ts';
import { hangingDriver } from '../support/hanging-driver.ts';
import { makeTmpHome } from '../support/tmp-home.ts';
import { approving, choosingModeOnly, fakeDialog, holdingDialog } from '../support/fake-dialog.ts';
import { noFocus } from '../../src/kernel/focus.ts';

// 长得像 token 的串在运行时拼出来，不写成字面量。
const jwt = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiIxMjM0NSJ9', 'c2lnbmF0dXJl' + 'LXZhbHVlLWZvci10ZXN0'].join('.');

const HOME_PAGE: FakePageSpec = {
  snapshot: '- button "Add" [ref=e2]',
  elements: { e2: {}, '#status': { text: 'Added' }, '#gone': { failWith: 'not-found' },
    '#amb': { failWith: 'other', hints: ['2 matches', `1) 可写 #amb >> nth=0 · button @(1,2 3x4) "Save ${jwt}"`] } },
};

function pages(): Record<string, FakePageSpec> {
  return {
    'http://localhost:5173/': HOME_PAGE,
    'http://localhost:5173/down': { gotoFailWith: 'timeout' },
    'http://localhost:5173/login-down': { gotoFailWith: 'other' },
    'http://localhost:5173/wall': { snapshot: '- textbox "Password"', passwordField: true },
    'http://localhost:5173/leak?token=abc123': {
      title: `<b>${jwt}</b>`,
      elements: { '#leak': { text: jwt }, '#markup': { text: `<img src=x onerror=alert(1)><b>${jwt}</b>` } },
    },
  };
}

let home: Home;
let k: KernelHandle;
const cleanups: (() => void | Promise<void>)[] = [];

function tmpHome(): Home {
  const t = makeTmpHome();
  cleanups.push(t.cleanup);
  return t.home;
}

// 测试里另起的内核：断言失败时也由 afterEach 停掉，不让测试进程挂住。
async function started(o: KernelOptions): Promise<KernelHandle> {
  const handle = await startKernel({ focus: noFocus, dialog: fakeDialog(), ...o });
  cleanups.push(() => handle.stop());
  return handle;
}

beforeEach(async () => {
  home = tmpHome();
  k = await startKernel({ focus: noFocus, home, driver: new FakeDriver({ pages: pages() }), dialog: fakeDialog(choosingModeOnly('默认')) });   // 登录前问模式的框回「默认」；别的框弹不出
});

afterEach(async () => {
  await k.stop();
  for (const c of cleanups.splice(0).reverse()) await c();
});

function firstLine(stream: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) resolve(buf.slice(0, nl));
    });
    stream.on('error', reject);
    stream.on('end', () => { reject(new Error('stream ended before a full line')); });
  });
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => { resolve(); });
  });
}

// 直接往内核的 socket 写 text，读回一行解析成对象。
type RawReply = { v: number; id: string; ok: boolean; error: { code: string; message: string } };
function raw(text: string): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(home.socket);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => { sock.write(text); });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        sock.destroy();
        resolve(JSON.parse(buf.slice(0, nl)) as RawReply);
      }
    });
    sock.on('error', reject);
    sock.on('close', () => { reject(new Error('closed without a reply')); });
  });
}

// 写完 text 后等对端关闭；对端在写的过程中就断开也算。
function rawExpectClosed(text: string): Promise<'closed'> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(home.socket);
    sock.on('connect', () => { sock.write(text); });
    sock.on('data', () => { reject(new Error('unexpected reply')); });
    sock.on('error', () => { /* EPIPE / ECONNRESET：对端已经断开 */ });
    sock.on('close', () => { resolve('closed'); });
  });
}

function keysOf(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) keysOf(x, out);
  else if (typeof v === 'object' && v !== null) {
    for (const [key, val] of Object.entries(v)) {
      out.push(key);
      keysOf(val, out);
    }
  }
  return out;
}

test('serves status; socket and pid file are 0600 inside a 0700 home', async () => {
  const r = await call(home, 'status', {});
  assert.ok(r.ok); const s = r.result as StatusResult;
  assert.equal(s.version, '0.1.0'); assert.equal(s.instance, 'stopped'); assert.equal(s.home, home.root);
  assert.equal(statSync(home.root).mode & 0o777, 0o700); assert.equal(statSync(home.socket).mode & 0o777, 0o600);
  assert.equal(statSync(home.pidFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(home.pidFile, 'utf8').trim(), String(process.pid));
});

test('the kernel calls dialog.prepare() once as it starts, and a dialog that reports itself unavailable makes the first rules approval needs-human (22)', async () => {
  let prepared = 0;
  const dialog = { show: fakeDialog().show, prepare: () => { prepared++; }, unavailable: () => '测试里没有桌面' };
  const h = tmpHome();
  writeFileSync(h.rulesFile, JSON.stringify({ version: 1, rules: [{ match: 'localhost', mode: 'default' }] }));
  await started({ home: h, driver: new FakeDriver({ pages: pages() }), dialog });
  assert.equal(prepared, 1);
  const r = await call(h, 'open', { url: 'http://localhost:5173/' });
  assert.ok(!r.ok);
  assert.equal(r.error.code, 'needs-human');
});

test('status lists every profile: default first, then the real directories under profiles, nothing created and no link followed', async () => {
  mkdirSync(home.profilesDir, { recursive: true, mode: 0o700 });
  for (const n of ['zeta', 'admin@t1', 'admin']) mkdirSync(join(home.profilesDir, n), { mode: 0o700 });
  mkdirSync(join(home.profilesDir, 'Bad Name'), { mode: 0o700 });
  symlinkSync(home.root, join(home.profilesDir, 'linked'));
  writeFileSync(join(home.profilesDir, 'admin.login.json'), JSON.stringify({ schema: 1, at: '2026-11-26T08:09:10.000Z', host: 'app.example.com' }));
  const r = await call(home, 'status', {});
  assert.ok(r.ok); const s = r.result as StatusResult;
  assert.deepEqual(s.profiles, [
    { name: 'default', state: 'missing', lastLogin: null, bound: null },
    { name: 'admin', state: 'never-launched', lastLogin: { at: '2026-11-26T08:09:10.000Z', host: 'app.example.com' }, bound: null },
    { name: 'admin@t1', state: 'never-launched', lastLogin: null, bound: null },
    { name: 'zeta', state: 'never-launched', lastLogin: null, bound: null },
  ]);
  assert.equal(s.instance, 'stopped');
  assert.ok(!existsSync(join(home.profilesDir, 'default')));
  assert.deepEqual(keysOf(r).filter(isSensitiveKey), []);
});

test('status reports pid, driver and sessions, and no key in it is a sensitive key', async () => {
  const open = await call(home, 'open', { url: 'http://localhost:5173/', name: 'orders' });
  assert.ok(open.ok);
  const r = await call(home, 'status', {});
  assert.ok(r.ok); const s = r.result as StatusResult;
  assert.equal(s.pid, process.pid); assert.equal(s.instance, 'running');
  assert.equal(s.driver.name, 'fake'); assert.equal(s.driver.capabilities.selectorDialect, 'playwright');
  assert.deepEqual(s.sessions.map((x) => x.name), ['orders']);
  assert.deepEqual(s.profiles, [{ name: 'default', state: 'never-launched', lastLogin: null, bound: null }]);
  const first = await call(home, 'login.begin', { url: 'http://localhost:5173/' });
  assert.ok(!first.ok && first.error.code === 'wait-approval', 'localhost is not listed: the first login asks which mode');
  await sleep(5);   // 假对话框在后台回「默认」
  const lb = await call(home, 'login.begin', { url: 'http://localhost:5173/' });
  assert.ok(lb.ok); assert.ok((await call(home, 'login.end', { loginId: (lb.result as { loginId: string }).loginId })).ok);
  const after = await call(home, 'status', {});
  assert.ok(after.ok);
  const login = (after.result as StatusResult).profiles[0]!.lastLogin;
  assert.equal(login?.host, 'localhost'); assert.match(login?.at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  const keys = keysOf(after);
  assert.ok(keys.includes('idleSec') && keys.includes('networkInterception'));
  assert.ok(['profiles', 'state', 'lastLogin', 'at', 'host'].every((k) => keys.includes(k)), keys.join());
  assert.deepEqual(keys.filter(isSensitiveKey), []);
  assert.equal(statSync(home.logFile).mode & 0o777, 0o600);
});

test('status reports the rules state, rereads the file first, and its keys are not sensitive', async () => {
  const h = tmpHome();
  await started({ home: h, driver: new FakeDriver() });
  const rules = async (): Promise<StatusResult['rules']> => {
    const r = await call(h, 'status', {}); assert.ok(r.ok); return (r.result as StatusResult).rules;
  };
  assert.deepEqual(await rules(), { count: 0, hash: null, error: null, pending: null, pendingHash: null, approvals: 'absent', approvalsChanged: false });
  writeFileSync(h.rulesFile, '{"version":1,"rules":[{"match":"*.example.com","mode":"readonly"}]}');
  const pending = await rules();   // 没有批准过：文件是待批的，生效的还是「没有规则」
  assert.equal(pending.count, 0); assert.equal(pending.hash, null); assert.equal(pending.error, null);
  assert.match(pending.pending?.hash ?? '', /^sha256:[0-9a-f]{16}$/); assert.equal(pending.pending?.tooLong, false);
  assert.match(pending.pendingHash ?? '', /^sha256:[0-9a-f]{16}$/);
  writeFileSync(h.rulesFile, '{"version":1,"rules":null}');
  const bad = await rules();
  assert.equal(bad.count, 0); assert.equal(bad.pending, null); assert.match(bad.error ?? '', /rules must be an array/);
  const raw = await call(h, 'status', {});
  assert.deepEqual(keysOf(raw).filter(isSensitiveKey), []);
  assert.ok(keysOf(raw).includes('approvalsChanged') && keysOf(raw).includes('approvals') && keysOf(raw).includes('pending'));
});

test('over the socket: a changed rules.json makes open and login.begin answer wait-approval (21) until the person clicks, status shows it pending, and the retry then goes through', async () => {
  const h = tmpHome();
  const { dialog, release } = holdingDialog();
  await started({ home: h, driver: new FakeDriver({ pages: pages() }), dialog });
  writeFileSync(h.rulesFile, '{"version":1,"rules":[{"match":"example.com","mode":"readonly"}]}');
  for (const [method, params] of [['open', { url: 'http://localhost:5173/' }], ['login.begin', { url: 'http://localhost:5173/' }]] as const) {
    const r = await call(h, method, params);
    assert.ok(!r.ok && r.error.code === 'wait-approval', method);
    assert.match(r.ok ? '' : r.error.message, /等人在弹框里批准：域名规则的改动（请求 a-[0-9a-f]{6}）/);
  }
  assert.equal(dialog.requests.length, 1);
  const st = await call(h, 'status', {}); assert.ok(st.ok);
  assert.equal((st.result as StatusResult).rules.count, 0, 'the approved rules are still none');
  release();
  await sleep(5);
  const ok = await call(h, 'open', { url: 'http://localhost:5173/' });   // 人在弹框里点了批准（假对话框）：原样重试
  assert.ok(ok.ok);
  const after = await call(h, 'status', {}); assert.ok(after.ok);
  assert.deepEqual([(after.result as StatusResult).rules.count, (after.result as StatusResult).rules.pending], [1, null]);
  assert.equal(dialog.requests.length, 1);
});

// ---- A6：待批框可见、等批日志折叠（R18、R26） ----

test('over the socket: status lists the waiting dialog (kind, title, ageSec, expiresInSec) and answer 21 says which button to click; the reply carries no approvalId; 61 polls of one dialog leave 3 log lines, the last two with x30', async () => {
  const h = tmpHome();
  let t = 5_000_000;
  const { dialog, release } = holdingDialog();
  await started({ home: h, driver: new FakeDriver({ pages: pages() }), dialog, now: () => t });
  writeFileSync(h.rulesFile, '{"version":1,"rules":[{"match":"example.com","mode":"readonly"}]}');
  const waitLines = (): string[] => readFileSync(h.logFile, 'utf8').split('\n').filter((l) => / open \S+ wait-approval \d+ms/.test(l));
  const pendingOf = async (): Promise<StatusResult['pendingApprovals']> => {
    const st = await call(h, 'status', {}); assert.ok(st.ok); return (st.result as StatusResult).pendingApprovals;
  };
  assert.deepEqual(await pendingOf(), []);
  let first: Awaited<ReturnType<typeof call>> | undefined;
  for (let i = 0; i < 61; i++) {
    const r = await call(h, 'open', { url: 'http://localhost:5173/' });   // 每次都是新的协议请求 id
    assert.ok(!r.ok && r.error.code === 'wait-approval');
    first ??= r;
    t += 1000;
  }
  assert.ok(first !== undefined && !first.ok);
  assert.deepEqual(Object.keys(first.error).sort(), ['code', 'message', 'next']);
  assert.match(first.error.next ?? '', /^请人点弹框「e2k：域名规则改了」的「批准」，还剩 \d+ 秒$/);
  const lines = waitLines();
  assert.equal(lines.length, 3);
  assert.ok(!/ x\d+$/.test(lines[0]!), 'the first line has no count');
  assert.match(lines[1]!, / x30$/);
  assert.match(lines[2]!, / x30$/);
  assert.match(lines[0]!, / exit=21$/);   // 日志字段只是加在行里，折叠照旧
  assert.match(lines[1]!, / exit=21 x30$/);
  const [p] = await pendingOf();
  assert.deepEqual([p!.kind, p!.state, p!.title, p!.ageSec, p!.expiresInSec === null ? null : 120 - p!.expiresInSec], ['rules', 'showing', 'e2k：域名规则改了', 61, 61]);
  assert.match(p!.id, /^a-[0-9a-f]{6}$/);
  release();
  await sleep(5);
  assert.deepEqual(await pendingOf(), [], 'answered: no longer waiting');
});

// ---- R11：批准记录读不了就不启动；丢了就按只读兜底 ----

const APP_HOST = 'app.example.com';
const APP_URL = `http://${APP_HOST}/`;
const appPages = (): Record<string, FakePageSpec> => ({ ...pages(), [APP_URL]: HOME_PAGE });
const keptAside = (h: Home): string[] => readdirSync(h.root).filter((n) => n.startsWith('approvals.json.unreadable-'));
const refuses = (h: Home): Promise<boolean> => new Promise((resolve) => {
  const c = createConnection(h.socket);
  c.once('connect', () => { c.destroy(); resolve(false); });
  c.once('error', () => { c.destroy(); resolve(true); });
});
const POST = (pageId: string, url = `${APP_URL}api/items`) => ({ pageId, method: 'POST', url, topUrl: APP_URL, body: '{"a":1}', contentType: 'application/json' });

test('an approvals record that cannot be read: the kernel does not start (needs-human), keeps the file aside, and leaves no socket and no pid file behind', async () => {
  const h = tmpHome();
  writeFileSync(h.approvalsFile, '{');
  await assert.rejects(started({ home: h, driver: new FakeDriver() }),
    (e: E2kError) => e.code === 'needs-human' && /^批准记录读不了，已留底为 approvals\.json\.unreadable-\d{14}(-\d+)?；确认后删掉它或放回能读的版本再启动$/.test(e.message));
  const aside = keptAside(h);
  assert.equal(aside.length, 1);
  assert.equal(readFileSync(join(h.root, aside[0]!), 'utf8'), '{', 'the original content is kept');
  assert.equal(existsSync(h.approvalsFile), false, 'the original name is free');
  assert.equal(existsSync(h.socket), false); assert.equal(existsSync(h.pidFile), false);
  assert.equal(await refuses(h), true, 'nothing is listening');
  await assert.rejects(call(h, 'status', {}), (e: E2kError) => e.code === 'needs-human');
});

test('an approvals record that is a directory or a symlink is unreadable too: kept aside, refused, nothing left listening', async () => {
  for (const make of [(h: Home) => { mkdirSync(h.approvalsFile); }, (h: Home) => { symlinkSync('/nonexistent-target', h.approvalsFile); }]) {
    const h = tmpHome();
    make(h);
    await assert.rejects(started({ home: h, driver: new FakeDriver() }), (e: E2kError) => e.code === 'needs-human');
    assert.equal(keptAside(h).length, 1); assert.equal(existsSync(h.approvalsFile), false);
    assert.equal(existsSync(h.socket), false); assert.equal(existsSync(h.pidFile), false);
  }
});

test('a start refused over an unreadable record does not touch the file of a kernel that is already running', async () => {
  writeFileSync(home.approvalsFile, '{');   // 在跑的内核（beforeEach）还在用它内存里的批准
  await assert.rejects(startKernel({ focus: noFocus, home, driver: new FakeDriver(), dialog: fakeDialog() }), /内核已在运行/);
  assert.equal(readFileSync(home.approvalsFile, 'utf8'), '{');
  assert.deepEqual(keptAside(home), []);
  assert.ok((await call(home, 'status', {})).ok);
});

const LOGGED_IN_MESSAGE = '批准记录不存在，但有 profile 登录过：登录时选的模式（只读、不允许）已经丢失。放回能读的 approvals.json，或确认后删掉 profiles/ 下的 *.login.json 再启动，之后对要只读或不允许的主机重新 login 选模式';
const noKernel = async (h: Home): Promise<void> => {
  assert.equal(existsSync(h.socket), false); assert.equal(existsSync(h.pidFile), false);
  assert.equal(await refuses(h), true, 'nothing is listening');
};

test('no approvals record but a profile was logged in: the kernel does not start (needs-human, the ruled sentence), no socket and no pid file are left, nothing listens', async () => {
  const h = tmpHome();
  recordLogin(h, 'default', new Date(), APP_HOST);
  await assert.rejects(started({ home: h, driver: new FakeDriver({ pages: appPages() }) }), (e: E2kError) => e.code === 'needs-human' && e.message === LOGGED_IN_MESSAGE);
  await noKernel(h);
  assert.equal(existsSync(h.approvalsFile), false, 'nothing was created');
});

test('an unreadable record is kept aside and refused; the next start is refused too, now by the kept-aside file, and nothing is listening either time', async () => {
  const h = tmpHome();
  writeFileSync(h.approvalsFile, '{');
  await assert.rejects(started({ home: h, driver: new FakeDriver() }), (e: E2kError) => e.code === 'needs-human' && /^批准记录读不了，已留底为 /.test(e.message));
  const [aside] = keptAside(h); assert.ok(aside !== undefined);
  await noKernel(h);
  await assert.rejects(started({ home: h, driver: new FakeDriver() }),
    (e: E2kError) => e.code === 'needs-human' && e.message === `有留底的批准记录 ${aside}：放回能读的版本并改名为 approvals.json，或确认后删掉它和 profiles/ 下的 *.login.json 再启动（登录时选的只读、不允许模式会丢失，之后要重新 login 选）`);
  await noKernel(h);
  assert.deepEqual(keptAside(h), [aside], 'the kept-aside file is left where it is');
});

test('putting a readable record back starts the kernel; deleting the kept-aside file and the login records starts it fresh, and a write is let through as usual', async () => {
  const back = tmpHome();
  recordLogin(back, 'default', new Date(), APP_HOST);
  writeFileSync(back.approvalsFile, JSON.stringify({ schema: 1, rules: null, writes: {}, hostModes: { [APP_HOST]: 'readonly' } }));
  const fake = new FakeDriver({ pages: appPages() });
  await started({ home: back, driver: fake });
  const r = await call(back, 'open', { url: APP_URL }); assert.ok(r.ok);
  assert.equal((r.result as OpenResult).mode, 'readonly', 'the mode that was put back is in force');
  const clean = tmpHome();
  writeFileSync(clean.approvalsFile, '{');
  await assert.rejects(started({ home: clean, driver: new FakeDriver() }), (e: E2kError) => e.code === 'needs-human');
  rmSync(join(clean.root, keptAside(clean)[0]!));
  const fake2 = new FakeDriver({ pages: appPages() });
  await started({ home: clean, driver: fake2 });
  const o = await call(clean, 'open', { url: APP_URL }); assert.ok(o.ok);
  assert.equal((o.result as OpenResult).mode, 'default');
  assert.equal((await fake2.emitRequest(POST(fake2.openPages().at(-1)!))).action, 'continue');
});

test('no approvals record, nothing kept aside and nobody logged in (a fresh install): the kernel starts as usual and rules need approving', async () => {
  const h = tmpHome();
  const fake = new FakeDriver({ pages: appPages() });
  await started({ home: h, driver: fake });
  const st = await call(h, 'status', {}); assert.ok(st.ok);
  assert.equal((st.result as StatusResult).rules.approvals, 'absent');
  const r = await call(h, 'open', { url: APP_URL }); assert.ok(r.ok);
  assert.equal((r.result as OpenResult).mode, 'default');
  assert.equal((await fake.emitRequest(POST(fake.openPages().at(-1)!))).action, 'continue');
});

test('a login.json counts by existing, not by being readable or having a profile directory: a corrupt one or one whose directory was deleted refuses start, with no socket and no pid file; a readable approvals record is never refused for one', async () => {
  const corrupt = tmpHome();
  mkdirSync(corrupt.profilesDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(corrupt.profilesDir, 'default.login.json'), '{');
  await assert.rejects(started({ home: corrupt, driver: new FakeDriver() }), (e: E2kError) => e.code === 'needs-human' && e.message === LOGGED_IN_MESSAGE);
  await noKernel(corrupt);
  const gone = tmpHome();
  recordLogin(gone, 'work', new Date(), APP_HOST);                  // profiles/work/ 从没建过，等同于目录已删
  assert.equal(existsSync(join(gone.profilesDir, 'work')), false);
  await assert.rejects(started({ home: gone, driver: new FakeDriver() }), (e: E2kError) => e.code === 'needs-human' && e.message === LOGGED_IN_MESSAGE);
  await noKernel(gone);
  const ok = tmpHome();
  recordLogin(ok, 'default', new Date(), APP_HOST);
  writeFileSync(ok.approvalsFile, JSON.stringify({ schema: 1, rules: null, writes: {}, hostModes: {} }));
  await started({ home: ok, driver: new FakeDriver() });
});

test('a second start on the same home is refused while the first is alive', async () => {
  await assert.rejects(startKernel({ focus: noFocus, home, driver: new FakeDriver(), dialog: fakeDialog() }), /内核已在运行/);
  assert.ok((await call(home, 'status', {})).ok);                       // 第一个不受影响
  assert.equal(readFileSync(home.pidFile, 'utf8').trim(), String(process.pid));
});

test('leftovers of a killed kernel do not block start', async () => {
  const stale = tmpHome();
  const child = spawn(process.execPath, ['test/support/stale-kernel.ts', stale.root]);
  cleanups.push(() => { child.kill('SIGKILL'); });
  assert.equal(await firstLine(child.stdout), 'ready');                // 等它打印 ready
  child.kill('SIGKILL'); await exited(child);
  assert.ok(existsSync(stale.pidFile)); assert.ok(existsSync(stale.socket));   // 被强杀，来不及清理
  const k2 = await started({ home: stale, driver: new FakeDriver() });
  assert.ok((await call(stale, 'status', {})).ok);
  assert.equal(readFileSync(stale.pidFile, 'utf8').trim(), String(process.pid));
  await k2.stop();
});

test('a pid file pointing at a live process without a socket needs a human', async () => {
  const lonely = tmpHome();
  writeFileSync(lonely.pidFile, String(process.pid));                   // 活着的进程（测试自己），但没有 socket
  await assert.rejects(startKernel({ focus: noFocus, home: lonely, driver: new FakeDriver(), dialog: fakeDialog() }), (e: E2kError) => e.code === 'needs-human');
  assert.ok(existsSync(lonely.pidFile));                                // 不自动删
});

test('call() without a kernel says the kernel is not running', async () => {
  const emptyHome = tmpHome();
  await assert.rejects(call(emptyHome, 'status', {}), (e: E2kError) => e.code === 'needs-human');
});

test('bad requests get a usage error and the server stays up', async () => {
  assert.deepEqual([(await raw('not json\n')).error.code, (await raw('not json\n')).id], ['usage', '-']);
  assert.equal((await raw('{"v":1,"id":"a","method":"approve","params":{}}\n')).error.code, 'usage');
  assert.equal((await raw('{"v":1,"id":"a","method":"status","params":{"x":1}}\n')).id, 'a');
  assert.equal(await rawExpectClosed('x'.repeat(2 * 1024 * 1024)), 'closed');
  assert.ok((await call(home, 'status', {})).ok);
});

test('open, step, close round trip writes the report', async () => {
  const open = await call(home, 'open', { url: 'http://localhost:5173/' });
  assert.ok(open.ok); const session = (open.result as OpenResult).session;
  const step = await call(home, 'step', { session, ops: [{ op: 'click', target: 'e2' }] });
  const close = await call(home, 'close', { session, verdict: { value: 'pass' } });
  assert.ok(step.ok && close.ok); assert.ok(existsSync((close.result as CloseResult).reportPath));
  const log = readFileSync(home.logFile, 'utf8');
  for (const method of ['open', 'step', 'close']) assert.match(log, new RegExp(`^\\S+ ${method} [0-9a-f-]{36} ok \\d+ms session=${session} exit=0$`, 'm'));
  assert.ok(!log.includes('localhost:5173'));                            // 不记参数和响应内容
});

// ---- 日志字段：会话 id、退出码、用法错误的类别 slug；不记任何地址、参数值 ----

const logLines = (h: Home, method: string): string[] => readFileSync(h.logFile, 'utf8').split('\n').filter((l) => new RegExp(` ${method} \\S+ `).test(l));

test('the log line of a step carries the session id and the exit code the CLI will exit with (11 for a failed action, not just ok)', async () => {
  const open = await call(home, 'open', { url: 'http://localhost:5173/' });
  assert.ok(open.ok); const session = (open.result as OpenResult).session;
  const step = await call(home, 'step', { session, ops: [{ op: 'click', target: '#gone' }] });
  assert.ok(step.ok); assert.equal((step.result as StepResult).exit, 11);
  const [line] = logLines(home, 'step');
  assert.match(line!, new RegExp(` step [0-9a-f-]{36} ok \\d+ms session=${session} exit=11$`));
  assert.match(logLines(home, 'open')[0]!, new RegExp(` open [0-9a-f-]{36} ok \\d+ms session=${session} exit=0$`), 'open: the id comes from the result');
  const wall = await call(home, 'open', { url: 'http://localhost:5173/wall' });
  assert.ok(wall.ok && (wall.result as OpenResult).blocked === 'login');
  assert.match(logLines(home, 'open')[1]!, / exit=20$/, 'a login wall exits 20, as the CLI does');
});

test('a usage error logs the exit code and a fixed category slug, and the line holds no address, host, query or parameter value', async () => {
  const marker = 'zzmarker7';
  const open = await call(home, 'open', { url: 'http://localhost:5173/' });
  assert.ok(open.ok); const session = (open.result as OpenResult).session;
  const badStep = await call(home, 'step', { session, ops: [{ op: 'goto', url: `http://example.com/${marker}?q=${marker}` }], [marker]: marker });
  assert.ok(!badStep.ok && badStep.error.code === 'usage');
  const badOpen = await call(home, 'open', { url: `http://example.com/${marker}?q=${marker}`, name: marker.toUpperCase() });
  assert.ok(!badOpen.ok && badOpen.error.code === 'usage');
  const log = readFileSync(home.logFile, 'utf8');
  assert.match(logLines(home, 'step')[0]!, new RegExp(` step [0-9a-f-]{36} usage \\d+ms session=${session} exit=2 usage=unexpected-key$`));
  assert.match(logLines(home, 'open')[1]!, / open [0-9a-f-]{36} usage \d+ms exit=2 usage=[a-z-]+$/, 'no session on an open that failed');
  for (const bad of [marker, marker.toUpperCase(), 'example.com', 'localhost', '?q=', 'http']) assert.ok(!log.includes(bad), bad);
});

test('a request that is not even JSON is logged with its exit code and category too', async () => {
  await raw('not json\n');
  assert.match(logLines(home, '-')[0]!, / - - usage \d+ms exit=2 usage=[a-z-]+$/);
});

test('a login wall comes back as blocked + next, and neither key is sensitive', async () => {
  const open = await call(home, 'open', { url: 'http://localhost:5173/wall' });
  assert.ok(open.ok); const o = open.result as OpenResult;
  assert.equal(o.blocked, 'login'); assert.match(o.next ?? '', /^页面停在登录页.*login http:\/\/localhost:5173\/wall 登录后重试；若这是预期页面（如修改密码页）可忽略。会话仍开着，用完请 close$/);
  const step = await call(home, 'step', { session: o.session, ops: [{ op: 'snapshot' }] });
  assert.ok(step.ok); const r = step.result as StepResult;
  assert.deepEqual([r.exit, r.blocked], [20, 'login']);
  const keys = [...keysOf(open), ...keysOf(step)];
  assert.ok(keys.includes('blocked') && keys.includes('next'));
  for (const key of keys) assert.ok(!isSensitiveKey(key), key);
});

test('a failed action comes back with redacted hints, and the key is not sensitive', async () => {
  const open = await call(home, 'open', { url: 'http://localhost:5173/' });
  assert.ok(open.ok);
  const step = await call(home, 'step', { session: (open.result as OpenResult).session, ops: [{ op: 'click', target: '#amb' }] });
  assert.ok(step.ok); const r = (step.result as StepResult).results[0]!;
  assert.equal(r.outcome, 'failed'); assert.equal(r.hints?.length, 2); assert.equal(r.hints?.[0], '2 matches');
  assert.ok(r.hints?.[1]?.includes('>> nth=0')); assert.ok(!JSON.stringify(step).includes(jwt));
  const keys = keysOf(step);
  assert.ok(keys.includes('hints') && keys.includes('seq')); for (const key of keys) assert.ok(!isSensitiveKey(key), key);
});

test('step keepGoing travels over the socket: the batch goes on after a failure, and seq/keepGoing are not sensitive keys', async () => {
  const open = await call(home, 'open', { url: 'http://localhost:5173/' });
  assert.ok(open.ok); const session = (open.result as OpenResult).session;
  const params = { session, ops: [{ op: 'click', target: '#gone' }, { op: 'snapshot' }], keepGoing: true };
  const step = await call(home, 'step', params);
  assert.ok(step.ok); const r = step.result as StepResult;
  assert.deepEqual(r.results.map((x) => x.outcome), ['failed', 'ok']); assert.equal(r.exit, 11);
  assert.equal(r.results[1]!.seq, r.results[0]!.seq + 1);
  for (const key of [...keysOf(step), ...Object.keys(params)]) assert.ok(!isSensitiveKey(key), key);
  const bad = await call(home, 'step', { ...params, keepGoing: 'yes' });
  assert.equal(bad.ok, false);
});

test('open touch travels over the socket, a non-boolean is refused, and touch is not a sensitive key', async () => {
  const params = { url: 'http://localhost:5173/', touch: true };
  const open = await call(home, 'open', params);
  assert.ok(open.ok);
  for (const key of [...keysOf(open), ...Object.keys(params)]) assert.ok(!isSensitiveKey(key), key);
  const bad = await call(home, 'open', { url: 'http://localhost:5173/', touch: 'yes' });
  assert.equal(bad.ok, false);
});

test('responses are redacted but kernel identifiers survive', async () => {
  const open = await call(home, 'open', { url: 'http://localhost:5173/leak?token=abc123', name: 'a'.repeat(40) });
  assert.ok(open.ok); const o = open.result as OpenResult;
  assert.equal(o.name, 'a'.repeat(40)); assert.ok(existsSync(o.runDir)); assert.ok(!o.url.includes('abc123'));
  assert.ok(!o.title.includes(jwt));
  const step = await call(home, 'step', { session: o.session,
    ops: [{ op: 'text', target: '#leak' }, { op: 'text', target: '#markup' }, { op: 'screenshot' }] });
  assert.ok(step.ok); assert.ok(!JSON.stringify(step).includes(jwt));
  const results = (step.result as StepResult).results;
  assert.match(String(results[1]?.output), /^<img src=x onerror=alert\(1\)><b>\[REDACTED\]<\/b>$/);
  assert.ok(existsSync(join(o.runDir, String(results[2]?.shot))));      // 内核给的路径原样保留
  const status = await call(home, 'status', {});
  assert.ok(status.ok); assert.ok(!JSON.stringify(status).includes('abc123'));
  assert.deepEqual((status.result as StatusResult).sessions.map((x) => x.name), ['a'.repeat(40)]);
});

test('error messages are redacted on the way out too', async () => {
  const other = tmpHome();
  const k2 = await started({ home: other,
    driver: new FakeDriver({ failOpenWith: new E2kError('action-failed', `could not open <a href="/x?token=abc123">${jwt}</a>`) }) });
  const r = await call(other, 'open', { url: 'http://localhost:5173/' });
  assert.ok(!r.ok); assert.equal(r.error.code, 'action-failed');
  assert.equal(r.error.message, 'could not open <a href="/x?token=[REDACTED]">[REDACTED]</a>');
  await k2.stop();
});

test('a failed first navigation comes back as action-failed', async () => {
  const r = await call(home, 'open', { url: 'http://localhost:5173/down' });   // gotoFailWith: 'timeout'
  assert.ok(!r.ok && r.error.code === 'action-failed');
});

test('internal errors do not leak details to the client', async () => {
  const other = tmpHome();
  const k2 = await started({ home: other, driver: new FakeDriver({ failOpenWith: new Error(`boom at /private/path ${jwt}`) }) });
  const r = await call(other, 'open', { url: 'http://localhost:5173/' });
  assert.ok(!r.ok); assert.deepEqual(r.error, { code: 'internal', message: '内核内部错误，详见 kernel.log' });
  const log = readFileSync(other.logFile, 'utf8');
  assert.ok(log.includes('boom')); assert.ok(!log.includes(jwt));
  await k2.stop();
});

test('stop() closes sessions, stops the browser and removes socket and pid file', async () => {
  const open = await call(home, 'open', { url: 'http://localhost:5173/' });
  assert.ok(open.ok); const runDir = (open.result as OpenResult).runDir;
  await k.stop();
  assert.ok(!existsSync(home.socket)); assert.ok(!existsSync(home.pidFile));
  assert.equal(JSON.parse(readFileSync(join(runDir, 'result.json'), 'utf8')).closedBy, 'kernel-shutdown');
});

test('stop() closes the dialog first so a box still on screen does not outlive the kernel', async () => {
  await k.stop();   // beforeEach 起的那个先停掉
  const dialog = fakeDialog();
  let closed = 0;
  const k2 = await startKernel({ focus: noFocus, home, driver: new FakeDriver({ pages: pages() }), dialog: { show: (r) => dialog.show(r), close: () => { closed++; } } });
  await k2.stop();
  assert.equal(closed, 1);
  k = await startKernel({ focus: noFocus, home, driver: new FakeDriver({ pages: pages() }), dialog: fakeDialog() });   // afterEach 要有东西可停
});

test('a second stop() just returns', async () => {
  await k.stop();
  await k.stop();
  assert.ok(!existsSync(home.pidFile));
  await assert.rejects(call(home, 'status', {}), (e: E2kError) => e.code === 'needs-human');
});

test('stop() has its own deadline: a drain that never settles still stops the browser and exits', async () => {
  const slow = tmpHome();
  const h = hangingDriver(pages());
  const k2 = await started({ home: slow, driver: h.driver, stopDeadlineMs: 300 });
  const pending = call(slow, 'open', { url: 'http://localhost:5173/' }).catch((e: unknown) => e);
  while (!h.opened()) await sleep(10);
  const stopping = k2.stop();
  const during = await call(slow, 'open', { url: 'http://localhost:5173/' });       // 关停开始后的调用：busy 原样转回
  assert.ok(!during.ok); assert.equal(during.error.code, 'busy'); assert.equal(during.error.message, '内核正在关停');
  await stopping;
  assert.equal(h.stops(), 1);
  assert.ok(!existsSync(slow.socket)); assert.ok(!existsSync(slow.pidFile));
  assert.match(readFileSync(slow.logFile, 'utf8'), /关停超过 300 毫秒/);
  assert.equal(((await pending) as E2kError).code, 'internal');                  // 没等到回话的连接被断开
});

test('stop() is bounded by the deadline plus a short grace even when the browser instance never stops', async () => {
  const slow = tmpHome();
  const h = hangingDriver(pages(), { hangStop: true });
  const k2 = await started({ home: slow, driver: h.driver, stopDeadlineMs: 2000 });
  void call(slow, 'open', { url: 'http://localhost:5173/' }).catch(() => undefined);
  while (!h.opened()) await sleep(10);
  const t0 = Date.now();
  await k2.stop();
  const took = Date.now() - t0;
  assert.ok(took >= 1900, `stop() should wait for the drain deadline first (${took} ms)`);
  assert.ok(took < 3500, `stop() took ${took} ms: more than the deadline plus the grace`);   // 以前约是期限的 2 倍（4000 毫秒）
  assert.equal(h.stops(), 1);
  assert.ok(!existsSync(slow.socket)); assert.ok(!existsSync(slow.pidFile));
});

test('abort() cuts the shutdown short: the instance is stopped, connections dropped, files removed', async () => {
  const slow = tmpHome();
  const h = hangingDriver(pages(), { hangStop: true });
  const k2 = await started({ home: slow, driver: h.driver });   // 默认期限 45 秒：不靠它
  void call(slow, 'open', { url: 'http://localhost:5173/' }).catch(() => undefined);
  while (!h.opened()) await sleep(10);
  const stopping = k2.stop();
  await sleep(50);
  const t0 = Date.now();
  await k2.abort();
  await stopping;
  assert.ok(Date.now() - t0 < 1500, 'abort() must not wait for the deadline');
  assert.ok(h.stops() >= 1);
  assert.ok(!existsSync(slow.socket)); assert.ok(!existsSync(slow.pidFile));
});

test('a rejected sessions.shutdown() is logged and treated as not drained: the instance is stopped directly', async () => {
  const bad = tmpHome();
  const h = hangingDriver(pages());
  const k2 = await started({ home: bad, driver: h.driver, stopDeadlineMs: 300 });
  void call(bad, 'open', { url: 'http://localhost:5173/' }).catch(() => undefined);
  while (!h.opened()) await sleep(10);
  const m = mock.method(SessionManager.prototype, 'shutdown', () => Promise.reject(new Error(`drain blew up ${jwt}`)));
  try {
    await k2.stop();
  } finally {
    m.mock.restore();
  }
  const log = readFileSync(bad.logFile, 'utf8');
  assert.match(log, /关停收尾失败：Error: drain blew up/);
  assert.equal(log.split('\n').filter((l) => l.includes('关停收尾失败')).length, 1);   // 带 stack 的失败也只占一行
  assert.ok(!log.includes(jwt));
  assert.equal(h.stops(), 1);                                   // 按没 drain 完处理：直接停了实例
  assert.ok(!existsSync(bad.socket)); assert.ok(!existsSync(bad.pidFile));
});

test('KernelLog.write keeps every entry on one line: CR and LF become spaces', () => {
  const quiet = tmpHome();
  const log = new KernelLog(quiet.logFile);
  log.write('a\nb\rc\r\nd');
  log.close();
  const lines = readFileSync(quiet.logFile, 'utf8').split('\n');
  assert.equal(lines.length, 2); assert.equal(lines[1], '');    // 一行加结尾换行
  assert.ok(!lines[0]!.includes('\r'));
  assert.ok(lines[0]!.endsWith(' a b c  d'));
});

test('listenerErrorLogger writes one redacted line to a 0600 kernel.log', () => {
  const quiet = tmpHome();
  listenerErrorLogger(quiet)(new Error(`listener failed at http://localhost:5173/x?token=abc123\nnext line ${jwt}`));
  const log = readFileSync(quiet.logFile, 'utf8');
  assert.equal(log.split('\n').filter((l) => l !== '').length, 1);
  assert.ok(log.includes('listener failed')); assert.ok(!log.includes(jwt)); assert.ok(!log.includes('abc123'));
  assert.equal(statSync(quiet.logFile).mode & 0o777, 0o600);
});
