import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Approvals } from '../../src/kernel/approval.ts';
import type { DialogRequest, DialogResult } from '../../src/kernel/approval.ts';
import { ApprovalStore } from '../../src/kernel/approval-store.ts';
import { noFocus } from '../../src/kernel/focus.ts';
import { defaultOnlyResolver } from '../../src/kernel/mode.ts';
import type { ModeResolver } from '../../src/kernel/mode.ts';
import { SessionManager } from '../../src/kernel/sessions.ts';
import { allowAllPolicy } from '../../src/kernel/write-policy.ts';
import type { RunResult } from '../../src/report/result.ts';
import { E2kError } from '../../src/shared/errors.ts';
import { validateParams } from '../../src/shared/protocol.ts';
import { FakeDriver } from '../support/fake-driver.ts';
import type { FakePageSpec, RecordFail } from '../support/fake-driver.ts';
import { fakeDialog } from '../support/fake-dialog.ts';
import { makeTmpHome } from '../support/tmp-home.ts';

// open --record：人批准并选范围、只录视频 / 视频加 trace、trace 独占实例、录制出错不拖垮会话、异常收尾保住已录的部分。

const URL_HOME = 'http://localhost:5173/';
const HOME_PAGE: FakePageSpec = { snapshot: '- button "Add" [ref=e2]', elements: { e2: {} } };
const RECORD_TITLE = '录制会话';
const isCode = (code: string) => (e: unknown): boolean => e instanceof E2kError && e.code === code;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

type Answer = '只录视频' | '视频和 trace' | '拒绝' | 'hold';

function setup(answer: Answer, o: { modes?: ModeResolver; launchDelayMs?: number; pages?: Record<string, FakePageSpec>; recordHoldMs?: number } = {}) {
  const tmp = makeTmpHome();
  const fake = new FakeDriver({ pages: { [URL_HOME]: HOME_PAGE, 'http://localhost:5173/down': { gotoFailWith: 'timeout' }, ...o.pages }, ...(o.launchDelayMs === undefined ? {} : { launchDelayMs: o.launchDelayMs }) });
  const dialog = fakeDialog((r: DialogRequest): DialogResult | Promise<DialogResult> => {
    if (!r.title.includes(RECORD_TITLE)) return { kind: 'unavailable', why: 'unexpected box' };
    return answer === 'hold' ? new Promise<DialogResult>(() => {}) : { kind: 'button', button: answer };
  });
  const approvals = new Approvals(dialog, () => {});
  const sm = new SessionManager({
    driver: fake, home: tmp.home, modes: o.modes ?? defaultOnlyResolver, policy: allowAllPolicy,
    idleMs: 15 * 60_000, keepRuns: 20, now: () => new Date(), kernelVersion: '0.1.0', log: () => {},
    approvals, store: ApprovalStore.open(tmp.home.approvalsFile, () => {}), focus: noFocus, ...(o.recordHoldMs === undefined ? {} : { recordHoldMs: o.recordHoldMs }),
  });
  cleanups.push(async () => { await sm.shutdown(); tmp.cleanup(); });
  return { sm, fake, dialog, home: tmp.home, approvals };
}

const settle = (): Promise<void> => sleep(5);
const resultOf = (runDir: string): RunResult => JSON.parse(readFileSync(join(runDir, 'result.json'), 'utf8')) as RunResult;
const instanceOf = (fake: FakeDriver, i = 0) => (fake as unknown as { instances: { traceCalls: string[]; traceOn: boolean }[] }).instances[i]!;
const mode = (p: string): number => statSync(p).mode & 0o777;

// 开一场录制的会话：第一次发问，等人点完，第二次原样重试。
async function openRecorded(sm: SessionManager, extra: Record<string, unknown> = {}) {
  const params = { url: URL_HOME, record: true, ...extra };
  await assert.rejects(sm.open(params), isCode('wait-approval'));
  await settle();
  return sm.open(params);
}

test('the open params take record as a boolean and nothing else', () => {
  assert.deepEqual(validateParams('open', { url: URL_HOME, record: true }), { url: URL_HOME, record: true });
  for (const record of ['yes', 1, null, {}]) assert.throws(() => validateParams('open', { url: URL_HOME, record }), isCode('usage'));
});

test('open --record asks a person and answers 21 until they click: the box names the session, the host and what is recorded; no browser, no page before the answer', async () => {
  const { sm, fake, dialog } = setup('hold');
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), isCode('wait-approval'));
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), (e: E2kError) => e.code === 'wait-approval' && /录制会话/.test(e.message));
  assert.equal(dialog.requests.length, 1, 'the retry meets the same box');
  const req = dialog.requests[0]!;
  assert.match(req.title, /^e2k：录制会话（请求 a-[0-9a-f]{6}）$/);
  assert.deepEqual(req.buttons, ['拒绝', '只录视频', '视频和 trace']);
  assert.equal(req.defaultButton, '拒绝');
  const text = req.lines.join('\n');
  assert.match(text, /会话：session（profile default）/);
  assert.match(text, /页面所在主机：localhost/);
  assert.match(text, /cookie 和令牌/);
  assert.deepEqual([fake.launches, fake.openPages(), sm.list()], [0, [], []]);
});

test('without --record nothing is asked and nothing is recorded: no record key in the replies, start.record is null', async () => {
  const { sm, fake, dialog } = setup('只录视频');
  const r = await sm.open({ url: URL_HOME });
  assert.equal('record' in r, false);
  assert.equal(dialog.requests.length, 0);
  assert.equal(fake.calls.some((c) => c.method === 'startVideo'), false);
  const closed = await sm.close({ session: r.session });
  assert.equal('record' in closed, false);
  assert.equal(resultOf(closed.runDir).start.record, null);
});

test('a refusal is final: usage error, the instance is not started', async () => {
  const { sm, fake } = setup('拒绝');
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), isCode('wait-approval'));
  await settle();
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), (e: E2kError) => e.code === 'usage' && /拒绝了录制/.test(e.message));
  assert.deepEqual([fake.launches, fake.openPages()], [0, []]);
});

test('--record is refused outright (no box) on a host that is not in default mode', async () => {
  const readonlyHosts: ModeResolver = { ...defaultOnlyResolver, resolve: () => 'readonly' };
  const { sm, dialog } = setup('只录视频', { modes: readonlyHosts });
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), (e: E2kError) => e.code === 'usage' && /默认模式/.test(e.message));
  assert.equal(dialog.requests.length, 0, 'refused before any box');
});

test('answered 只录视频: video only, started before the first goto, sized by the viewport, stopped before the page is closed; the files are private and the report embeds the video', async () => {
  const { sm, fake, dialog } = setup('只录视频');
  const opened = await openRecorded(sm, { viewport: { width: 800, height: 600 } });
  assert.equal(dialog.requests.length, 1);
  assert.deepEqual(opened.record, { level: 'video', video: 'video.webm', trace: null, warnings: [] });
  const names = fake.calls.map((c) => c.method);
  assert.ok(names.indexOf('startVideo') < names.indexOf('goto'), 'recording starts before the first screen');
  assert.deepEqual(fake.calls.find((c) => c.method === 'startVideo')!.args, [join(opened.runDir, 'video.webm'), { width: 800, height: 600 }]);
  assert.deepEqual(instanceOf(fake).traceCalls, [], 'video only: no trace');
  const closed = await sm.close({ session: opened.session });
  const after = fake.calls.map((c) => c.method);
  assert.ok(after.lastIndexOf('stopVideo') < after.lastIndexOf('close'), 'the video is stopped while the page is still open');
  assert.deepEqual(closed.record, { level: 'video', video: 'video.webm', trace: null, warnings: [] });
  assert.equal(existsSync(join(closed.runDir, 'video.webm')), true);
  assert.equal(existsSync(join(closed.runDir, 'trace.zip')), false);
  assert.equal(mode(join(closed.runDir, 'video.webm')), 0o600);
  assert.deepEqual(resultOf(closed.runDir).start.record, { level: 'video', video: 'video.webm', trace: null, warnings: [] });
  const html = readFileSync(join(closed.runDir, 'report.html'), 'utf8');
  assert.match(html, /<video controls preload="metadata" width="640" src="video\.webm"><\/video>/);
  assert.match(html, /media-src 'self'/);
  assert.doesNotMatch(html, /show-trace/);
  assert.doesNotMatch(html, /<script/i);
});

test('answered 视频和 trace: both files are kept, the trace is started and stopped once, and the report says how to open it', async () => {
  const { sm, fake } = setup('视频和 trace');
  const opened = await openRecorded(sm);
  assert.deepEqual(opened.record, { level: 'trace', video: 'video.webm', trace: 'trace.zip', warnings: [] });
  const closed = await sm.close({ session: opened.session });
  assert.deepEqual(instanceOf(fake).traceCalls, ['start', 'stop']);
  assert.deepEqual(closed.record, { level: 'trace', video: 'video.webm', trace: 'trace.zip', warnings: [] });
  assert.equal(mode(join(closed.runDir, 'trace.zip')), 0o600);
  const html = readFileSync(join(closed.runDir, 'report.html'), 'utf8');
  assert.match(html, /npx playwright show-trace trace\.zip/);
  assert.match(html, /cookie 和令牌/);
});

test('trace takes the instance alone: a plain open and a login on the same profile are busy while it runs, a free profile is unaffected, and closing frees the instance', async () => {
  const { sm } = setup('视频和 trace');
  const rec = await openRecorded(sm);
  await assert.rejects(sm.open({ url: URL_HOME, name: 'other' }), (e: E2kError) => e.code === 'busy' && /trace/.test(e.message));
  await assert.rejects(sm.loginBegin({ url: URL_HOME }), (e: E2kError) => e.code === 'busy' && /trace/.test(e.message));
  const free = await sm.open({ url: URL_HOME, name: 'free', profile: 'default/t2' });   // 另一个槽：另一个浏览器实例
  await sm.close({ session: free.session });
  await sm.close({ session: rec.session });
  const again = await sm.open({ url: URL_HOME, name: 'again' });
  await sm.close({ session: again.session });
});

test('a trace request on a profile that already has a session is busy, keeps the approval, and goes through on a plain retry once the other session is closed', async () => {
  const { sm, dialog } = setup('视频和 trace');
  const other = await sm.open({ url: URL_HOME, name: 'other' });
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), isCode('wait-approval'));
  await settle();
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), (e: E2kError) => e.code === 'busy' && /独占/.test(e.message));
  await sm.close({ session: other.session });
  const rec = await sm.open({ url: URL_HOME, record: true });
  assert.equal(rec.record?.trace, 'trace.zip');
  assert.equal(dialog.requests.length, 1, 'the person is not asked a second time');
  await sm.close({ session: rec.session });
});

test('video only does not take the instance: another session can open next to it', async () => {
  const { sm } = setup('只录视频');
  const rec = await openRecorded(sm);
  const other = await sm.open({ url: URL_HOME, name: 'other' });
  await sm.close({ session: other.session });
  await sm.close({ session: rec.session });
});

const FAILS: [RecordFail[], (r: RunResult['start']['record']) => void][] = [
  [['video-start'], (r) => { assert.equal(r?.video, null); assert.match(r?.warnings[0] ?? '', /视频没有开始录/); assert.equal(r?.trace, 'trace.zip'); }],
  [['trace-start'], (r) => { assert.equal(r?.trace, null); assert.match(r?.warnings[0] ?? '', /trace 没有开始录/); assert.equal(r?.video, 'video.webm'); }],
  [['video-stop', 'video-no-file'], (r) => { assert.equal(r?.video, null); assert.match((r?.warnings ?? []).join('|'), /视频没有正常停下.*视频文件没有留下/); }],
  [['trace-stop'], (r) => { assert.equal(r?.trace, null); assert.match((r?.warnings ?? []).join('|'), /trace 没有正常停下.*trace 文件没有留下/); }],
  [['trace-no-file'], (r) => { assert.equal(r?.trace, null); assert.match((r?.warnings ?? []).join('|'), /trace 文件没有留下/); }],
];
for (const [fails, check] of FAILS) {
  test(`recording trouble (${fails.join(' + ')}) never fails the session: it is a warning, and the report is still written`, async () => {
    const { sm, fake } = setup('视频和 trace');
    for (const f of fails) fake.recordFails.add(f);
    const opened = await openRecorded(sm);
    const step = await sm.step({ session: opened.session, ops: [{ op: 'snapshot' }] });
    assert.equal(step.exit, 0, 'the session works as usual');
    const closed = await sm.close({ session: opened.session });
    assert.equal(existsSync(join(closed.runDir, 'report.html')), true);
    check(resultOf(closed.runDir).start.record);
    assert.deepEqual(closed.record, resultOf(closed.runDir).start.record);
  });
}

test('a start failure shows up in the open reply as a warning, and the report says the video was not recorded', async () => {
  const { sm, fake } = setup('只录视频');
  fake.recordFails.add('video-start');
  const opened = await openRecorded(sm);
  assert.equal(opened.record?.video, null);
  assert.match(opened.record?.warnings[0] ?? '', /视频没有开始录/);
  const closed = await sm.close({ session: opened.session });
  const html = readFileSync(join(closed.runDir, 'report.html'), 'utf8');
  assert.match(html, /视频：没有录成/);
  assert.doesNotMatch(html, /<video/);
});

test('the browser going away mid-session still ends the session with a report that says what could not be stopped, and frees the next session', async () => {
  const { sm, fake } = setup('视频和 trace');
  const opened = await openRecorded(sm);
  fake.closeInstance(0);   // 浏览器没了
  await sleep(50);
  const result = resultOf(opened.runDir);
  assert.equal(result.closedBy, 'browser-gone');
  assert.equal(result.start.record?.level, 'trace');
  assert.ok((result.start.record?.warnings.length ?? 0) > 0);
  const next = await sm.open({ url: URL_HOME, name: 'next' });   // 新实例，没被旧的独占挡住
  await sm.close({ session: next.session });
});

test('a kernel shutdown stops the recording like a close does', async () => {
  const { sm, fake } = setup('视频和 trace');
  const opened = await openRecorded(sm);
  await sm.shutdown();
  assert.equal(resultOf(opened.runDir).closedBy, 'kernel-shutdown');
  assert.equal(existsSync(join(opened.runDir, 'video.webm')), true);
  assert.equal(existsSync(join(opened.runDir, 'trace.zip')), true);
  assert.equal(instanceOf(fake).traceOn, false);
});

test('an open that fails after recording started leaves no run dir behind and does not keep the instance: a trace session can start right after', async () => {
  const { sm, fake, home } = setup('视频和 trace');
  const params = { url: 'http://localhost:5173/down', record: true, name: 'doomed' };
  await assert.rejects(sm.open(params), isCode('wait-approval'));
  await settle();
  await assert.rejects(sm.open(params), (e: E2kError) => e.code === 'action-failed');
  const doomedDir = join(home.runsDir, 'doomed');
  assert.deepEqual(existsSync(doomedDir) ? readdirSync(doomedDir) : [], [], 'no run dir left');
  assert.equal(instanceOf(fake).traceOn, false);
  const ok = await openRecorded(sm, { name: 'fine' });
  assert.equal(ok.record?.trace, 'trace.zip');
});

// ---- R10：批准的答复在第一个 await 之前被认领；任何一条失败路径都放回或丢掉，不留在「已认领」 ----

const BUSY_MESSAGE = '同一个录制批准正在被另一个 open 使用';
const isRecordBusy = (e: unknown): boolean => e instanceof E2kError && e.code === 'busy' && e.message === BUSY_MESSAGE && e.next === '等它结束后原样重试';
// 待批表里录制键现在的状态（私有表只读一眼：测试要看的正是「没卡在已认领」）。
const recordStates = (approvals: Approvals): string[] =>
  [...(approvals as unknown as { entries: Map<string, { state: string }> }).entries].filter(([k]) => k.startsWith('record:')).map(([, e]) => e.state);

test('two concurrent identical open --record after one click: exactly one session opens, the other is busy with the fixed message', async () => {
  const { sm, dialog } = setup('只录视频');
  const params = { url: URL_HOME, record: true };
  await assert.rejects(sm.open(params), isCode('wait-approval'));
  await settle();
  const settled = await Promise.allSettled([sm.open(params), sm.open(params)]);
  assert.deepEqual(settled.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  const bad = settled.find((x) => x.status === 'rejected') as PromiseRejectedResult;
  assert.ok(isRecordBusy(bad.reason), 'the loser gets the R10 busy error');
  assert.equal(sm.list().length, 1);
  assert.equal(dialog.requests.length, 1, 'one click, one box');
});

test('when the claimant fails (the browser does not start) the loser is busy, and the next retry needs no second click', async () => {
  const { sm, fake, dialog, approvals } = setup('只录视频');
  const params = { url: URL_HOME, record: true };
  await assert.rejects(sm.open(params), isCode('wait-approval'));
  await settle();
  const realLaunch = fake.launch.bind(fake);
  let first = true;
  fake.launch = async (...a: Parameters<typeof realLaunch>) => {
    await sleep(5);
    if (first) { first = false; throw new Error('launch failed'); }
    return realLaunch(...a);
  };
  const settled = await Promise.allSettled([sm.open(params), sm.open(params)]);
  assert.ok(settled.every((x) => x.status === 'rejected'));
  const reasons = settled.map((x) => (x as PromiseRejectedResult).reason);
  assert.ok(reasons.some(isRecordBusy), 'one of them lost the claim');
  assert.ok(reasons.some((e) => !isRecordBusy(e)), 'the other one failed on the launch');
  assert.deepEqual(recordStates(approvals), ['approved'], 'released, not stuck as claimed');
  const rec = await sm.open(params);
  assert.equal(rec.record?.level, 'video');
  assert.equal(dialog.requests.length, 1, 'the person is not asked a second time');
});

test('a failed instance start releases the key: the retry opens without a new box', async () => {
  const { sm, fake, dialog, approvals } = setup('只录视频');
  const params = { url: URL_HOME, record: true };
  await assert.rejects(sm.open(params), isCode('wait-approval'));
  await settle();
  const realLaunch = fake.launch.bind(fake);
  fake.launch = async () => { throw new Error('launch failed'); };
  await assert.rejects(sm.open(params), (e: unknown) => !isRecordBusy(e));
  assert.deepEqual(recordStates(approvals), ['approved']);
  fake.launch = realLaunch;
  assert.equal((await sm.open(params)).record?.level, 'video');
  assert.equal(dialog.requests.length, 1);
});

test('a kernel shutdown while an open --record is waiting for its instance throws, and the key is released', async () => {
  const { sm, approvals } = setup('只录视频', { launchDelayMs: 20 });
  const params = { url: URL_HOME, record: true };
  await assert.rejects(sm.open(params), isCode('wait-approval'));
  await settle();
  const opening = sm.open(params);
  assert.deepEqual(recordStates(approvals), ['claimed'], 'claimed in the same synchronous stretch as the gate');
  const stopped = sm.shutdown();
  await assert.rejects(opening);
  await stopped;
  assert.deepEqual(recordStates(approvals), ['approved'], 'not stuck as claimed');
});

test('too many profiles running (pin throws busy): the key is released', async () => {
  const { sm, approvals } = setup('只录视频');
  const params = { url: URL_HOME, record: true, profile: 'default/rec' };
  await assert.rejects(sm.open(params), isCode('wait-approval'));
  await settle();
  const keep: string[] = [];
  for (let i = 0; i < 4; i++) keep.push((await sm.open({ url: URL_HOME, name: `n${i}`, profile: `default/s${i}` })).session);
  await assert.rejects(sm.open(params), (e: unknown) => e instanceof E2kError && e.code === 'busy' && !isRecordBusy(e));
  assert.deepEqual(recordStates(approvals), ['approved']);
  for (const k of keep) await sm.close({ session: k });
  assert.equal((await sm.open(params)).record?.level, 'video');
});

test('once the instance is taken the answer is dropped: a failing openOn leaves nothing behind (not claimed, not approved)', async () => {
  const { sm, approvals } = setup('视频和 trace');
  const params = { url: 'http://localhost:5173/down', record: true, name: 'doomed' };
  await assert.rejects(sm.open(params), isCode('wait-approval'));
  await settle();
  await assert.rejects(sm.open(params), (e: E2kError) => e.code === 'action-failed');
  assert.deepEqual(recordStates(approvals), []);
});

test('a trace request that loses the instance claim (busy) hands the answer back approved', async () => {
  const { sm, approvals } = setup('视频和 trace');
  const other = await sm.open({ url: URL_HOME, name: 'other' });
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), isCode('wait-approval'));
  await settle();
  await assert.rejects(sm.open({ url: URL_HOME, record: true }), (e: E2kError) => e.code === 'busy' && /独占/.test(e.message));
  assert.deepEqual(recordStates(approvals), ['approved']);
  await sm.close({ session: other.session });
});

// ---- 录制期间页面离开默认模式：停录、保留已录的、写明原因 ----

const RO_URL = 'http://ro.example.com/page';
const DENY_URL = 'http://deny.example.com/page';

// 可变的规则解析器：ro 里的主机只读，deny 里的主机不允许，其余默认。
function modesOf(ro: string[] = ['ro.example.com'], deny: string[] = ['deny.example.com']) {
  const st = { ro: new Set(ro), deny: new Set(deny) };
  const resolver: ModeResolver = { ...defaultOnlyResolver, resolve: (h) => (st.deny.has(h) ? 'denied' : st.ro.has(h) ? 'readonly' : 'default') };
  return { st, resolver };
}

const nav = (pageId: string, url: string, from = URL_HOME) => ({ pageId, method: 'GET', url, isNavigation: true, topFrame: true, topUrl: from });
const callsOf = (fake: FakeDriver, method: string): number => fake.calls.filter((c) => c.method === method).length;

async function openWithModes(answer: Answer = '视频和 trace', extra: Record<string, unknown> = {}, o: { pages?: Record<string, FakePageSpec>; recordHoldMs?: number } = {}) {
  const m = modesOf();
  const env = setup(answer, { modes: m.resolver, ...o });
  const opened = await openRecorded(env.sm, extra);
  return { ...env, ...m, opened, pageId: env.fake.openPages().at(-1)! };
}

test('a navigation to a read-only host stops the recording before it is let through: video then trace, what was recorded is kept, the reason and time are in the record, and the instance is free again', async () => {
  const { sm, fake, opened, pageId } = await openWithModes();
  const decision = await fake.emitRequest(nav(pageId, RO_URL));
  assert.equal(decision.action, 'continue', 'the navigation itself is allowed');
  assert.equal(callsOf(fake, 'stopVideo'), 1, 'the video was stopped before the navigation was let go');
  assert.deepEqual(instanceOf(fake).traceCalls, ['start', 'stop']);
  const other = await sm.open({ url: URL_HOME, name: 'other' });   // 独占放掉了：同一个 profile 上能开别的会话（会话还没 close）
  await sm.close({ session: other.session });
  const step = await sm.step({ session: opened.session, ops: [{ op: 'snapshot' }] });
  assert.equal(step.exit, 0, 'the session carries on');
  const closed = await sm.close({ session: opened.session });
  assert.equal(callsOf(fake, 'stopVideo'), 1, 'closing does not stop it a second time');
  assert.deepEqual(instanceOf(fake).traceCalls, ['start', 'stop']);
  const rec = resultOf(closed.runDir).start.record!;
  assert.equal(rec.video, 'video.webm');
  assert.equal(rec.trace, 'trace.zip');
  assert.equal(existsSync(join(closed.runDir, 'video.webm')) && existsSync(join(closed.runDir, 'trace.zip')), true);
  assert.deepEqual([rec.stopped?.reason, rec.stopped?.host], ['left-default-mode', 'ro.example.com']);
  assert.match(rec.stopped?.at ?? '', /^\d{4}-\d\d-\d\dT/);
  assert.match(rec.warnings.join('|'), /页面导航到了非默认模式的主机 ro\.example\.com，已停止录制/);
  assert.deepEqual(closed.record, rec);
  const html = readFileSync(join(closed.runDir, 'report.html'), 'utf8');
  assert.match(html, /id="record-stopped"[^>]*>录制在 \S+ 停止：页面导航到了非默认模式的主机 ro\.example\.com/);
  assert.match(html, /<video controls/);
});

test('a navigation to a "deny" host is aborted without waiting, and it stops the recording all the same: the page did not leave, but a session that tried to go there is no longer recorded', async () => {
  const { sm, fake, opened, pageId } = await openWithModes();
  const decision = await fake.emitRequest(nav(pageId, DENY_URL));
  assert.equal(decision.action, 'abort', 'the kernel blocks it');
  await sleep(30);   // 被拦的导航不等停录：停在后台做完
  assert.equal(callsOf(fake, 'stopVideo'), 1);
  assert.deepEqual(instanceOf(fake).traceCalls, ['start', 'stop']);
  const closed = await sm.close({ session: opened.session });
  assert.equal(callsOf(fake, 'stopVideo'), 1, 'closing does not stop it again');
  const rec = resultOf(closed.runDir).start.record!;
  assert.deepEqual([rec.stopped?.reason, rec.stopped?.host], ['denied-navigation', 'deny.example.com']);
  assert.match(rec.warnings.join('|'), /页面尝试导航到不允许的主机 deny\.example\.com（已被拦下），已停止录制/);
  assert.deepEqual([rec.video, rec.trace], ['video.webm', 'trace.zip']);
  assert.match(readFileSync(join(closed.runDir, 'report.html'), 'utf8'), /页面尝试导航到不允许的主机（已被拦下） deny\.example\.com/);
});

test('a popup whose first navigation to a "deny" host cannot be attributed (the kernel lets that read through) stops a trace recording as a plain departure', async () => {
  const { fake, opened, sm } = await openWithModes();
  await fake.emitRequest({ pageId: null, method: 'GET', url: DENY_URL, isNavigation: true, topFrame: true, topUrl: null });
  await sleep(30);
  assert.equal(callsOf(fake, 'stopVideo'), 1);
  assert.equal((await sm.close({ session: opened.session })).record?.stopped?.reason, 'left-default-mode');
});

test('a request to a read-only host that is not a navigation (a script on the default page calling an API) does not stop the recording', async () => {
  const { sm, fake, opened, pageId } = await openWithModes();
  await fake.emitRequest({ pageId, method: 'GET', url: 'http://ro.example.com/api', topUrl: URL_HOME });
  assert.equal(callsOf(fake, 'stopVideo'), 0);
  const closed = await sm.close({ session: opened.session });
  assert.equal(closed.record?.stopped, undefined);
});

test('a popup of the session that sits on a read-only host stops the recording, with the opener on a default host', async () => {
  const { sm, fake, opened, pageId } = await openWithModes();
  const popup = fake.emitPopup(pageId, RO_URL);
  assert.equal((await fake.emitRequest({ pageId: popup.id, method: 'GET', url: RO_URL, isNavigation: true, topFrame: true, topUrl: RO_URL })).action, 'continue');
  assert.equal(callsOf(fake, 'stopVideo'), 1);
  const closed = await sm.close({ session: opened.session });
  assert.equal(closed.record?.stopped?.host, 'ro.example.com');
});

test('a popup whose first navigation cannot be attributed stops a trace recording (the instance is the session\'s alone), but not a video-only one (a popup is not in the video)', async () => {
  const trace = await openWithModes('视频和 trace');
  assert.equal((await trace.fake.emitRequest({ pageId: null, method: 'GET', url: RO_URL, isNavigation: true, topFrame: true, topUrl: null })).action, 'continue');
  assert.equal(callsOf(trace.fake, 'stopVideo'), 1);
  assert.equal((await trace.sm.close({ session: trace.opened.session })).record?.stopped?.host, 'ro.example.com');
  const video = await openWithModes('只录视频');
  await video.fake.emitRequest({ pageId: null, method: 'GET', url: RO_URL, isNavigation: true, topFrame: true, topUrl: null });
  assert.equal(callsOf(video.fake, 'stopVideo'), 0);
});

test('a rule change that turns the page\'s own host read-only stops the recording on the next request from it', async () => {
  const { sm, fake, st, opened, pageId } = await openWithModes();
  st.ro.add('localhost');
  await fake.emitRequest({ pageId, method: 'GET', url: 'http://localhost:5173/app.js', topUrl: URL_HOME });
  assert.equal(callsOf(fake, 'stopVideo'), 1);
  assert.match((await sm.close({ session: opened.session })).record?.stopped?.host ?? '', /^localhost$/);
});

test('trouble while stopping because of a navigation is a warning and the navigation is aborted (the trace may still be recording); close still writes the report', async () => {
  const { sm, fake, opened, pageId } = await openWithModes();
  fake.recordFails.add('video-stop');
  fake.recordFails.add('trace-stop');
  assert.equal((await fake.emitRequest(nav(pageId, RO_URL))).action, 'abort');
  assert.equal((await sm.step({ session: opened.session, ops: [{ op: 'snapshot' }] })).exit, 0);
  const closed = await sm.close({ session: opened.session });
  const rec = resultOf(closed.runDir).start.record!;
  assert.equal(rec.stopped?.host, 'ro.example.com');
  assert.match(rec.warnings.join('|'), /视频没有正常停下.*trace 没有正常停下/);
  assert.equal(existsSync(join(closed.runDir, 'report.html')), true);
});

test('a session that was forced read-only with --readonly keeps recording: it is the session\'s stance, not where the page went', async () => {
  const { sm, fake, opened, pageId } = await openWithModes('只录视频', { readonly: true });
  await fake.emitRequest(nav(pageId, 'http://localhost:5173/other'));
  assert.equal(callsOf(fake, 'stopVideo'), 0);
  assert.equal((await sm.close({ session: opened.session })).record?.stopped, undefined);
});

// ---- 等停录超时：中止导航（失败关闭），不让只读主机的内容进还在录的视频和 trace ----

const HOLD_TIMEOUT = '停录超时，导航被中止';
// 页面还在主页：一个新的 step 里断言地址等于主页（导航被中止，页面没动）。
async function assertStillHome(sm: SessionManager, session: string): Promise<void> {
  const r = await sm.step({ session, ops: [{ op: 'assert', kind: 'url', cmp: 'eq', expected: URL_HOME }] });
  assert.equal(r.results[0]!.outcome, 'match', 'the page is still on the home page');
}
const slowStopPages: Record<string, FakePageSpec> = {
  [RO_URL]: { navRequest: true },
  [URL_HOME]: { ...HOME_PAGE, elements: { e2: {}, e3: { clickNavigatesTo: RO_URL } } },
};

test('the recording cannot stop in time: a goto to a read-only host is aborted and fails (exit 11), the warning and the notice say so, and the page stays put', async () => {
  const { sm, fake, opened } = await openWithModes('视频和 trace', {}, { pages: slowStopPages, recordHoldMs: 40 });
  fake.recordFails.add('trace-stop-hang');
  const step = await sm.step({ session: opened.session, ops: [{ op: 'goto', url: RO_URL }, { op: 'snapshot' }] });
  assert.equal(step.results[0]!.outcome, 'failed');
  assert.equal(step.exit, 11);
  assert.ok(step.notices.includes(HOLD_TIMEOUT), 'the same sentence is in the step notices');
  await assertStillHome(sm, opened.session);
  const closed = await sm.close({ session: opened.session });
  const rec = resultOf(closed.runDir).start.record!;
  assert.deepEqual(rec.warnings.filter((w) => w === HOLD_TIMEOUT), [HOLD_TIMEOUT]);
  assert.deepEqual(closed.record?.warnings.filter((w) => w === HOLD_TIMEOUT), [HOLD_TIMEOUT]);
  assert.equal(rec.stopped?.reason, 'left-default-mode');
});

test('the recording cannot stop in time: a click that triggers the same navigation stays ok (the click happened), the navigation is aborted, and the notice and the warning say so', async () => {
  const { sm, fake, opened } = await openWithModes('视频和 trace', {}, { pages: slowStopPages, recordHoldMs: 40 });
  fake.recordFails.add('trace-stop-hang');
  const step = await sm.step({ session: opened.session, ops: [{ op: 'click', target: 'e3' }] });
  assert.equal(step.results[0]!.outcome, 'ok');
  assert.equal(step.exit, 0);
  assert.ok(step.notices.includes(HOLD_TIMEOUT));
  await assertStillHome(sm, opened.session);
  const closed = await sm.close({ session: opened.session });
  assert.ok(closed.record?.warnings.includes(HOLD_TIMEOUT));
  assert.ok(resultOf(closed.runDir).start.record!.warnings.includes(HOLD_TIMEOUT));
});

// ---- 停录自己放弃（出错或 30 秒超时）：之后每一次离开默认模式的顶层导航都中止（失败关闭），不离开的照常放行 ----

const OTHER_URL = 'http://localhost:5173/other';
const gaveUpPages: Record<string, FakePageSpec> = { ...slowStopPages, [OTHER_URL]: { navRequest: true } };

test('the stop gave up (stopTrace rejected): the leaving goto is aborted, a retry is aborted too, the stop is not tried again, and a goto that stays in the default mode still goes through', async () => {
  const { sm, fake, opened } = await openWithModes('视频和 trace', {}, { pages: gaveUpPages });
  fake.recordFails.add('trace-stop');
  const first = await sm.step({ session: opened.session, ops: [{ op: 'goto', url: RO_URL }] });
  assert.equal(first.results[0]!.outcome, 'failed');
  assert.equal(first.exit, 11);
  assert.ok(first.notices.includes(HOLD_TIMEOUT), 'the same sentence as for a stop that timed out');
  await assertStillHome(sm, opened.session);
  assert.deepEqual(instanceOf(fake).traceCalls, ['start', 'stop']);
  const retry = await sm.step({ session: opened.session, ops: [{ op: 'goto', url: RO_URL }] });
  assert.equal(retry.results[0]!.outcome, 'failed', 'the retry is aborted although the stop is long over');
  assert.equal(retry.exit, 11);
  assert.ok(retry.notices.includes(HOLD_TIMEOUT));
  await assertStillHome(sm, opened.session);
  assert.deepEqual(instanceOf(fake).traceCalls, ['start', 'stop'], 'the stop is not tried again');
  const stay = await sm.step({ session: opened.session, ops: [{ op: 'goto', url: OTHER_URL }] });
  assert.equal(stay.results[0]!.outcome, 'ok', 'a navigation that does not leave the default mode is not blocked');
  assert.equal(stay.notices.includes(HOLD_TIMEOUT), false);
  const closed = await sm.close({ session: opened.session });
  assert.deepEqual(closed.record?.warnings.filter((w) => w === HOLD_TIMEOUT), [HOLD_TIMEOUT], 'the warning is recorded once');
});

test('the stop gave up: a click that triggers a leaving navigation later stays ok but the navigation is aborted, and a popup that cannot be attributed is aborted too', async () => {
  const { sm, fake, opened, pageId } = await openWithModes('视频和 trace', {}, { pages: gaveUpPages });
  fake.recordFails.add('trace-stop');
  await sm.step({ session: opened.session, ops: [{ op: 'goto', url: RO_URL }] });
  const step = await sm.step({ session: opened.session, ops: [{ op: 'click', target: 'e3' }] });
  assert.equal(step.results[0]!.outcome, 'ok');
  assert.equal(step.exit, 0);
  assert.ok(step.notices.includes(HOLD_TIMEOUT));
  await assertStillHome(sm, opened.session);
  assert.equal((await fake.emitRequest({ pageId: null, method: 'GET', url: RO_URL, isNavigation: true, topFrame: true, topUrl: null })).action, 'abort');
  assert.equal((await fake.emitRequest({ pageId: null, method: 'GET', url: OTHER_URL, isNavigation: true, topFrame: true, topUrl: null })).action, 'continue');
  assert.equal((await fake.emitRequest(nav(pageId, 'http://deny.example.com/'))).action, 'abort', 'a denied navigation is blocked as before (and leaves no unhandled rejection)');
  await sm.close({ session: opened.session });
});

test('a recording that stops within the limit does not abort: the navigation goes through and there is no timeout sentence', async () => {
  const { sm, fake, opened } = await openWithModes('视频和 trace', {}, { pages: slowStopPages, recordHoldMs: 2000 });
  const step = await sm.step({ session: opened.session, ops: [{ op: 'goto', url: RO_URL }] });
  assert.equal(step.results[0]!.outcome, 'ok');
  assert.equal(step.notices.includes(HOLD_TIMEOUT), false);
  assert.equal(callsOf(fake, 'stopVideo'), 1);
  const closed = await sm.close({ session: opened.session });
  assert.equal(closed.record?.warnings.includes(HOLD_TIMEOUT), false);
});
