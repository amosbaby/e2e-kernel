import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Approvals, checkDialogText, defaultExec, noDialog, headlessDialog, osascriptDialog } from '../../src/kernel/approval.ts';
import type { DialogRequest, DialogResult, ExecFn } from '../../src/kernel/approval.ts';
import type { E2kError } from '../../src/shared/errors.ts';
import { METHODS, exitCodeFor, parseRequest } from '../../src/shared/protocol.ts';
import { fakeDialog } from '../support/fake-dialog.ts';

const isUsage = (e: E2kError): boolean => e.code === 'usage';
const sleepTick = (): Promise<void> => new Promise((r) => { setImmediate(r); });

function req(over: Partial<DialogRequest> = {}): DialogRequest {
  return { title: '一个标题', lines: ['第一行', '第二行'], buttons: ['不允许', '允许'], defaultButton: '不允许', timeoutSec: 30, ...over };
}

// ---- osascriptDialog ----

interface Call { file: string; args: string[]; timeout: number }

function dialogWith(reply: (c: Call) => string | Error, managerName: string | null = 'Aqua') {
  const calls: Call[] = [];
  const exec: ExecFn = async (file, args, o) => {
    const c = { file, args, timeout: o.timeout };
    calls.push(c);
    const r = reply(c);
    if (r instanceof Error) throw r;
    return { stdout: r };
  };
  let asked = 0;
  const dialog = osascriptDialog({ exec, managerName: async () => { asked++; return managerName; } });
  return { dialog, calls, asked: () => asked };
}

test('osascriptDialog: a click comes back as that button; stdout ends with one newline', async () => {
  const d = dialogWith(() => 'button returned:允许, gave up:false\n');
  assert.deepEqual(await d.dialog.show(req()), { kind: 'button', button: '允许' });
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0]!.file, 'osascript');
});

test('osascriptDialog: giving up is a timeout', async () => {
  const d = dialogWith(() => 'button returned:, gave up:true\n');
  assert.deepEqual(await d.dialog.show(req()), { kind: 'timeout' });
});

test('osascriptDialog: a button name with a comma is read whole, and only if it is one of the buttons', async () => {
  const d = dialogWith(() => 'button returned:好的, 允许, gave up:false\n');
  assert.deepEqual(await d.dialog.show(req({ buttons: ['不允许', '好的, 允许'], defaultButton: '不允许' })), { kind: 'button', button: '好的, 允许' });
  const e = dialogWith(() => 'button returned:允许,允许, gave up:false\n');
  assert.equal((await e.dialog.show(req())).kind, 'unavailable');
});

test('osascriptDialog: anything but the exact shape is unavailable', async () => {
  const bad: (string | Error)[] = [
    'button returned:允许, gave up:false\nextra\n',
    'button returned:允许, gave up:false\n\n',
    'button returned:允许, gave up:false\r\n',
    ' button returned:允许, gave up:false\n',
    'button returned:允许, gave up:maybe\n',
    'button returned:别的, gave up:false\n',
    'button returned:, gave up:false\n',
    '',
    'extra\nbutton returned:允许, gave up:false\n',
    Object.assign(new Error('Command failed'), { code: 1 }),
    Object.assign(new Error('timed out'), { killed: true, signal: 'SIGKILL' }),
  ];
  for (const reply of bad) {
    const d = dialogWith(() => reply);
    assert.equal((await d.dialog.show(req())).kind, 'unavailable', String(reply instanceof Error ? reply.message : JSON.stringify(reply)));
  }
});

// osascript 用户取消（点了被当作系统取消键的按钮；真机实测按 Esc 对框没有作用）：非 0 退出，stderr 里是 "User canceled. (-128)"。
const canceled = (): Error => Object.assign(new Error('Command failed: osascript'), { code: 1, stderr: '0:130: execution error: User canceled. (-128)\n' });

test('osascriptDialog: the user canceling (-128, "User canceled") counts as pressing the default button, not as a broken dialog', async () => {
  const d = dialogWith(() => canceled());
  assert.deepEqual(await d.dialog.show(req()), { kind: 'button', button: '不允许' });
  const three = dialogWith(() => canceled());
  assert.deepEqual(await three.dialog.show(req({ buttons: ['不登录', '默认', '只读'], defaultButton: '不登录' })), { kind: 'button', button: '不登录' });
  // 只认 stderr 里的取消：别的非 0 退出、超时被杀、消息里碰巧有这几个字，仍是弹不出
  for (const e of [
    Object.assign(new Error('Command failed'), { code: 1, stderr: 'execution error: Application isn\'t running. (-600)\n' }),
    Object.assign(new Error('User canceled. (-128)'), { code: 1 }),
    Object.assign(new Error('timed out'), { killed: true, signal: 'SIGKILL', stderr: 'User canceled. (-128)' }),
  ]) {
    assert.equal((await dialogWith(() => e).dialog.show(req())).kind, 'unavailable');
  }
});

test('Approvals + osascriptDialog: a canceled box is a refusal (default button), the dialog is not marked broken, and the next box is still shown', async () => {
  let n = 0;
  const exec: ExecFn = async () => { n++; if (n === 1) throw canceled(); return { stdout: 'button returned:允许, gave up:false\n' }; };
  const a = new Approvals(osascriptDialog({ exec, managerName: async () => 'Aqua' }), () => {}, { now: () => 0 });
  assert.equal(a.ask('k1', 'login', req(), ['允许']).status, 'pending');
  await sleepTick(); await sleepTick();
  assert.deepEqual(a.ask('k1', 'login', req(), ['允许']), { status: 'denied', cooling: false });
  assert.equal(a.ask('k2', 'rules', req(), ['允许']).status, 'pending');   // 不同类：不受冷却影响，且没有被标成弹不出
  await sleepTick(); await sleepTick();
  assert.deepEqual(a.ask('k2', 'rules', req(), ['允许']), { status: 'approved', button: '允许' });
  assert.equal(n, 2);
});

// 真的 defaultExec（不弹真框）：用 `sh -c` 代替 osascript，造出和真 osascript 一样的「stderr 有 -128、退出码 1」。
// Node 的 execFile 回调式的 error 对象上没有 stderr，要 defaultExec 自己挂上；手工拼的 Error 看不出这个洞（终审复审发现）。
const shExec = (script: string): ExecFn => (_file, _args, o) => defaultExec('sh', ['-c', script], o);

test('osascriptDialog with the real defaultExec: a canceled box (-128 on stderr, exit 1) is the default button, the dialog is not marked broken, and the next box still shows; other stderr is unavailable', async () => {
  const cancel = osascriptDialog({ exec: shExec('echo "0:130: execution error: User canceled. (-128)" >&2; exit 1'), managerName: async () => 'Aqua' });
  assert.deepEqual(await cancel.show(req()), { kind: 'button', button: '不允许' });
  assert.deepEqual(await cancel.show(req({ buttons: ['不登录', '默认', '只读'], defaultButton: '不登录' })), { kind: 'button', button: '不登录' }, 'asked again: still usable');
  for (const script of ['echo "execution error: Application isn\'t running. (-600)" >&2; exit 1', 'exit 1', 'echo "User canceled. (-128)"; exit 1']) {   // 最后一条在 stdout，不是 stderr
    const d = osascriptDialog({ exec: shExec(script), managerName: async () => 'Aqua' });
    assert.equal((await d.show(req())).kind, 'unavailable', script);
  }
  // 经 Approvals：-128 是拒绝，且没有标 broken（之后另一类框照常弹、批准）
  let n = 0;
  const exec: ExecFn = (f, a, o) => (n++ === 0 ? shExec('echo "User canceled. (-128)" >&2; exit 1')(f, a, o) : Promise.resolve({ stdout: 'button returned:允许, gave up:false\n' }));
  const a = new Approvals(osascriptDialog({ exec, managerName: async () => 'Aqua' }), () => {}, { now: () => 0 });
  assert.equal(a.ask('k1', 'login', req(), ['允许']).status, 'pending');
  for (let i = 0; i < 20 && a.stateOf('k1') !== 'denied'; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(a.ask('k1', 'login', req(), ['允许']), { status: 'denied', cooling: false });
  assert.equal(a.ask('k2', 'rules', req(), ['允许']).status, 'pending');
  for (let i = 0; i < 20 && a.stateOf('k2') !== 'approved'; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(a.ask('k2', 'rules', req(), ['允许']), { status: 'approved', button: '允许' });
});

test('osascriptDialog: the same text without a trailing newline is accepted (only one newline is stripped, none is required)', async () => {
  const d = dialogWith(() => 'button returned:允许, gave up:false');
  assert.deepEqual(await d.dialog.show(req()), { kind: 'button', button: '允许' });
});

test('osascriptDialog: the dialog text goes through argv, never into the script lines', async () => {
  const body = ['正文 "引号" \\ 反斜杠', '`反引号` $(x)'];
  const r = req({ title: '标题 with "quote"', lines: body, buttons: ['按钮甲', '按钮乙', '按钮丙'], defaultButton: '按钮乙', timeoutSec: 42 });
  const d = dialogWith(() => 'button returned:按钮甲, gave up:false\n');
  await d.dialog.show(r);
  const args = d.calls[0]!.args;
  const scriptLines = args.flatMap((a, i) => (args[i - 1] === '-e' ? [a] : []));
  assert.ok(scriptLines.length >= 3);
  assert.equal(scriptLines[0], 'on run argv');
  for (const secret of [...body, r.title, ...r.buttons, '42', '按钮', '正文', '标题']) {
    assert.ok(!scriptLines.some((l) => l.includes(secret)), `script mentions ${secret}`);
  }
  const rest = args.slice(args.indexOf('--') + 1);
  assert.deepEqual(rest, [body.join('\n'), r.title, '按钮乙', '42', '按钮甲', '按钮乙', '按钮丙']);
  assert.ok(scriptLines.every((l) => l.includes('argv') || l === 'end run'));
});

test('osascriptDialog: the kill timeout is the dialog timeout plus 15 seconds', async () => {
  const d = dialogWith(() => 'button returned:允许, gave up:false\n');
  await d.dialog.show(req({ timeoutSec: 20 }));
  assert.equal(d.calls[0]!.timeout, 35_000);
});

test('osascriptDialog: outside an Aqua session it is unavailable and never runs osascript', async () => {
  for (const name of ['Background', 'System', '', null]) {
    const d = dialogWith(() => 'button returned:允许, gave up:false\n', name);
    assert.equal((await d.dialog.show(req())).kind, 'unavailable');
    assert.equal((await d.dialog.show(req())).kind, 'unavailable');
    assert.equal(d.calls.length, 0);
    assert.equal(d.asked(), 1, 'launchctl is asked once');
  }
});

test('osascriptDialog: a failing launchctl lookup is unavailable', async () => {
  const calls: Call[] = [];
  const dialog = osascriptDialog({ exec: async (file, args, o) => { calls.push({ file, args, timeout: o.timeout }); return { stdout: '' }; }, managerName: async () => { throw new Error('x'); } });
  assert.equal((await dialog.show(req())).kind, 'unavailable');
  assert.equal(calls.length, 0);
});

test('osascriptDialog: a malformed request is unavailable and runs nothing', async () => {
  const d = dialogWith(() => 'button returned:允许, gave up:false\n');
  for (const r of [req({ buttons: [], defaultButton: 'x' }), req({ buttons: ['a', 'b', 'c', 'd'], defaultButton: 'a' }), req({ defaultButton: '没有' }),
    req({ buttons: ['a', 'a'], defaultButton: 'a' }), req({ buttons: ['a\nb'], defaultButton: 'a\nb' }), req({ timeoutSec: 0 }), req({ timeoutSec: 1.5 })]) {
    assert.equal((await d.dialog.show(r)).kind, 'unavailable');
  }
  assert.equal(d.calls.length, 0);
});

test('noDialog is always unavailable', async () => {
  assert.deepEqual(await noDialog.show(req()), { kind: 'unavailable', why: '内核以 --no-dialogs 启动' });
});

test('osascriptDialog.close() kills a box that is still open (the real child process goes away) and later boxes are unavailable', async () => {
  // 用 `sh -c 'sleep 30'` 代替 osascript：close 后子进程要被杀，show 立刻以 unavailable 返回，不等 30 秒。
  const pidFile = join(mkdtempSync(join(tmpdir(), 'e2k-dlg-')), 'pid');
  const d = osascriptDialog({ exec: (_f, _a, o) => defaultExec('sh', ['-c', `echo $$ > '${pidFile}'; exec sleep 30`], o), managerName: async () => 'Aqua' });
  const shown = d.show(req());
  for (let i = 0; i < 40 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(pid > 0);
  const t0 = Date.now();
  d.close?.();
  assert.deepEqual(await shown, { kind: 'unavailable', why: '内核正在停止' });
  assert.ok(Date.now() - t0 < 3000, 'did not wait for the 30 s sleep');
  await new Promise((r) => setTimeout(r, 100));
  assert.throws(() => process.kill(pid, 0), (e: NodeJS.ErrnoException) => e.code === 'ESRCH', 'the child process is gone');
  assert.deepEqual(await d.show(req()), { kind: 'unavailable', why: '内核正在停止' }, 'closed: no new box');
});

test('osascriptDialog.close() with nothing open is harmless, and a box that finished before close is unaffected', async () => {
  const d = osascriptDialog({ exec: async () => ({ stdout: 'button returned:允许, gave up:false\n' }), managerName: async () => 'Aqua' });
  assert.deepEqual(await d.show(req()), { kind: 'button', button: '允许' });
  d.close?.(); d.close?.();
});

test('noDialog and headlessDialog know up front that they cannot show: the first ask is unavailable and nothing is queued or shown', async () => {
  assert.equal(noDialog.unavailable?.(), '内核以 --no-dialogs 启动');
  assert.equal(headlessDialog.unavailable?.(), '内核以 --headless 启动，没有人在桌面前');
  for (const [dialog, why] of [[noDialog, '内核以 --no-dialogs 启动'], [headlessDialog, '内核以 --headless 启动，没有人在桌面前']] as const) {
    const a = new Approvals(dialog, () => {}, { now: clock().now });
    assert.deepEqual(a.ask('k', 'rules', req(), APPROVE), { status: 'unavailable', why });
    assert.equal(a.stateOf('k'), undefined);
  }
});

test('osascriptDialog: unavailable() is null before prepare() and until launchctl answers; a non-Aqua answer makes it the reason, Aqua keeps it null', async () => {
  for (const [name, want] of [['Background', '当前不在图形登录会话里，弹不了框'], ['Aqua', null], [null, '当前不在图形登录会话里，弹不了框']] as const) {
    let answer: (n: string | null) => void = () => {};
    let asked = 0;
    const d = osascriptDialog({ exec: async () => ({ stdout: '' }), managerName: () => { asked++; return new Promise((r) => { answer = r; }); } });
    assert.equal(d.unavailable?.(), null, 'before prepare');
    assert.equal(asked, 0);
    d.prepare?.();
    d.prepare?.();
    assert.equal(asked, 1, 'asked once');
    assert.equal(d.unavailable?.(), null, 'launchctl has not answered yet');
    answer(name);
    await sleepTick();
    assert.equal(d.unavailable?.(), want);
  }
  const failing = osascriptDialog({ exec: async () => ({ stdout: '' }), managerName: async () => { throw new Error('x'); } });
  failing.prepare?.();
  await sleepTick();
  assert.equal(failing.unavailable?.(), '当前不在图形登录会话里，弹不了框');
});

test('osascriptDialog: a box requested while launchctl is still answering is not started when close() comes first', async () => {
  let answer: (n: string | null) => void = () => {};
  let execs = 0;
  const d = osascriptDialog({ exec: async () => { execs++; return { stdout: 'button returned:允许, gave up:false\n' }; }, managerName: () => new Promise((r) => { answer = r; }) });
  const shown = d.show(req());
  await sleepTick();
  d.close?.();
  answer('Aqua');
  assert.deepEqual(await shown, { kind: 'unavailable', why: '内核正在停止' });
  assert.equal(execs, 0, 'osascript was never started');
});

test('headlessDialog is always unavailable and says why', async () => {
  assert.deepEqual(await headlessDialog.show(req()), { kind: 'unavailable', why: '内核以 --headless 启动，没有人在桌面前' });
});

// ---- checkDialogText ----

test('checkDialogText: 200 characters per line and 1500 for the body', () => {
  checkDialogText(req({ lines: ['a'.repeat(200)] }));
  assert.throws(() => { checkDialogText(req({ lines: ['a'.repeat(201)] })); }, (e: E2kError) => isUsage(e) && /内容太长/.test(e.message) && e.next === '拆开再来');
  checkDialogText(req({ lines: Array.from({ length: 5 }, () => 'a'.repeat(200)) }));   // 5*200 + 4 个换行 = 1004
  assert.throws(() => { checkDialogText(req({ lines: Array.from({ length: 8 }, () => 'a'.repeat(200)) })); }, isUsage);   // 8*200 + 7 = 1607
  assert.throws(() => { checkDialogText(req({ lines: Array.from({ length: 1501 }, () => 'a') })); }, isUsage);
});

// ---- Approvals ----

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

// 一个由测试手动放行的框：show 返回的 promise 在 release 时才结束。
function manualDialog() {
  const waiting: { r: DialogRequest; settle: (x: DialogResult) => void; fail: (e: unknown) => void }[] = [];
  const seen: DialogRequest[] = [];
  return {
    seen, waiting,
    dialog: { show: (r: DialogRequest) => new Promise<DialogResult>((settle, fail) => { seen.push(r); waiting.push({ r, settle, fail }); }) },
    async release(x: DialogResult): Promise<void> { waiting.shift()!.settle(x); await sleepTick(); },
  };
}

const APPROVE = ['允许'];

test('Approvals: asking the same key three times shows one dialog, with one id, and the title carries the id', async () => {
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: clock().now });
  const first = a.ask('k', 'rules', req(), APPROVE);
  assert.equal(first.status, 'pending');
  const id = first.status === 'pending' ? first.id : '';
  assert.match(id, /^a-[0-9a-f]{6}$/);
  assert.deepEqual(a.ask('k', 'rules', req(), APPROVE), { status: 'pending', id });
  assert.deepEqual(a.ask('k', 'rules', req(), APPROVE), { status: 'pending', id });
  assert.equal(m.seen.length, 1);
  assert.equal(m.seen[0]!.title, `一个标题（请求 ${id}）`);
  assert.deepEqual(m.seen[0]!.lines, ['第一行', '第二行']);
  await m.release({ kind: 'button', button: '允许' });
  assert.deepEqual(a.ask('k', 'rules', req(), APPROVE), { status: 'approved', button: '允许' });
});

test('Approvals: two keys at once show one dialog; the second comes up only after the first is done', async () => {
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: clock().now });
  const one = a.ask('one', 'rules', req({ title: '甲' }), APPROVE);
  const two = a.ask('two', 'writes', req({ title: '乙' }), APPROVE);
  assert.equal(one.status, 'pending'); assert.equal(two.status, 'pending');
  assert.notDeepEqual(one, two);
  assert.deepEqual(m.seen.map((r) => r.title.slice(0, 1)), ['甲']);
  await m.release({ kind: 'button', button: '允许' });
  assert.deepEqual(m.seen.map((r) => r.title.slice(0, 1)), ['甲', '乙']);
  assert.deepEqual(a.ask('one', 'rules', req({ title: '甲' }), APPROVE), { status: 'approved', button: '允许' });
  assert.equal(a.ask('two', 'writes', req({ title: '乙' }), APPROVE).status, 'pending');
  await m.release({ kind: 'timeout' });
  assert.equal(m.seen.length, 2);
});

test('Approvals: queued dialogs are shown first come first served', async () => {
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: clock().now });
  for (const [k, kind] of [['a', 'rules'], ['b', 'writes'], ['c', 'login']] as const) a.ask(k, kind, req({ title: k }), APPROVE);
  await m.release({ kind: 'timeout' });
  await m.release({ kind: 'timeout' });
  assert.deepEqual(m.seen.map((r) => r.title.slice(0, 1)), ['a', 'b', 'c']);
});

test('Approvals: a click on another button is a denial; the same kind is then refused for 60 s without a dialog', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  a.ask('k1', 'rules', req(), APPROVE);
  await m.release({ kind: 'button', button: '不允许' });
  assert.deepEqual(a.ask('k1', 'rules', req(), APPROVE), { status: 'denied', cooling: false });
  c.advance(59_000);
  assert.deepEqual(a.ask('k2', 'rules', req(), APPROVE), { status: 'denied', cooling: true });
  assert.equal(m.seen.length, 1);
  assert.equal(a.ask('k3', 'writes', req(), APPROVE).status, 'pending');   // 别的类不受影响
  await m.release({ kind: 'timeout' });
  c.advance(2_000);   // 距离拒绝 61 秒
  assert.equal(a.ask('k2', 'rules', req(), APPROVE).status, 'pending');
  assert.equal(m.seen.length, 3);
  await m.release({ kind: 'button', button: '允许' });
  // k1 自己的拒绝一直记着：过了冷却也不再问，直到 forget（或内核重启）。
  assert.deepEqual(a.ask('k1', 'rules', req(), APPROVE), { status: 'denied', cooling: false });
  c.advance(60 * 60_000);
  assert.deepEqual(a.ask('k1', 'rules', req(), APPROVE), { status: 'denied', cooling: false });
  a.forget('k1');
  assert.equal(a.ask('k1', 'rules', req(), APPROVE).status, 'pending');
});

test('Approvals: the seventh dialog within 10 minutes is unavailable; the window slides', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  for (let i = 0; i < 6; i++) {
    assert.equal(a.ask(`k${i}`, 'rules', req(), APPROVE).status, 'pending');
    await m.release({ kind: 'button', button: '允许' });
    c.advance(10_000);
  }
  assert.deepEqual(a.ask('k6', 'rules', req(), APPROVE), { status: 'unavailable', why: '弹框太频繁，请人看一下' });
  assert.equal(m.seen.length, 6);
  c.advance(10 * 60_000);
  assert.equal(a.ask('k6', 'rules', req(), APPROVE).status, 'pending');
  assert.equal(m.seen.length, 7);
});

test('Approvals: an approval stays until forget, then the same key is a new question', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  a.ask('k', 'writes', req(), APPROVE);
  await m.release({ kind: 'button', button: '允许' });
  c.advance(60 * 60_000);
  for (let i = 0; i < 3; i++) assert.deepEqual(a.ask('k', 'writes', req(), APPROVE), { status: 'approved', button: '允许' });
  assert.equal(m.seen.length, 1);
  a.forget('k');
  assert.equal(a.ask('k', 'writes', req(), APPROVE).status, 'pending');
  assert.equal(m.seen.length, 2);
});

test('Approvals: forgetApproved drops approved answers that match, and keeps denied and still-open ones', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  a.ask('rules:1', 'rules', req(), APPROVE);
  await m.release({ kind: 'button', button: '允许' });
  a.ask('rules:2', 'rules', req(), APPROVE);
  await m.release({ kind: 'button', button: '不允许' });   // 被拒
  c.advance(120_000);
  a.ask('rules:3', 'rules', req(), APPROVE);               // 弹着，没答
  a.ask('other', 'writes', req(), APPROVE);                // 排队，没答
  await sleepTick();
  a.forgetApproved((k) => k.startsWith('rules:'));
  assert.equal(a.ask('rules:1', 'rules', req(), APPROVE).status, 'pending', 'the approved one is a new question again');
  assert.deepEqual(a.ask('rules:2', 'rules', req(), APPROVE), { status: 'denied', cooling: false }, 'a refusal is kept');
  assert.equal(a.ask('rules:3', 'rules', req(), APPROVE).status, 'pending');
});

test('Approvals: only the buttons the caller listed approve', async () => {
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: clock().now });
  const three = req({ buttons: ['不登录', '默认', '只读'], defaultButton: '不登录' });
  a.ask('k', 'login', three, ['默认', '只读']);
  await m.release({ kind: 'button', button: '只读' });
  assert.deepEqual(a.ask('k', 'login', three, ['默认', '只读']), { status: 'approved', button: '只读' });
});

test('Approvals: a timeout forgets the key, so asking again shows a new dialog', async () => {
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: clock().now });
  a.ask('k', 'rules', req(), APPROVE);
  await m.release({ kind: 'timeout' });
  assert.equal(a.ask('k', 'rules', req(), APPROVE).status, 'pending');
  assert.equal(m.seen.length, 2);
});

test('Approvals: unavailable or a throwing dialog is logged, never thrown, and everything after is unavailable', async () => {
  for (const how of ['unavailable', 'throws'] as const) {
    const logs: string[] = [];
    const dialog = how === 'unavailable'
      ? fakeDialog(() => ({ kind: 'unavailable', why: '没有桌面' }))
      : fakeDialog(() => { throw new Error('boom /secret/path'); });
    const a = new Approvals(dialog, (l) => { logs.push(l); }, { now: clock().now });
    assert.equal(a.ask('k', 'rules', req(), APPROVE).status, 'pending');
    assert.equal(a.ask('queued', 'writes', req(), APPROVE).status, 'pending');
    await sleepTick(); await sleepTick();
    assert.equal(logs.length, 1);
    assert.ok(!logs[0]!.includes('/secret/path'));
    assert.equal(a.ask('k', 'rules', req(), APPROVE).status, 'unavailable');
    assert.equal(a.ask('queued', 'writes', req(), APPROVE).status, 'unavailable');
    assert.equal(a.ask('other', 'login', req(), APPROVE).status, 'unavailable');
    assert.equal(dialog.requests.length, 1, 'no further dialog is shown');
  }
});

test('Approvals: a 201-character line throws usage and shows nothing', () => {
  const dialog = fakeDialog(() => ({ kind: 'button', button: '允许' }));
  const a = new Approvals(dialog, () => {}, { now: clock().now });
  assert.throws(() => a.ask('k', 'rules', req({ lines: ['x'.repeat(201)] }), APPROVE), isUsage);
  assert.equal(dialog.requests.length, 0);
  assert.equal(a.ask('k', 'rules', req(), APPROVE).status, 'pending');   // 没留下半截状态
});

test('Approvals: a colliding id is drawn again', async () => {
  const ids = ['a-000001', 'a-000001', 'a-000002'];
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: clock().now, newId: () => ids.shift()! });
  assert.deepEqual(a.ask('x', 'rules', req(), APPROVE), { status: 'pending', id: 'a-000001' });
  assert.deepEqual(a.ask('y', 'writes', req(), APPROVE), { status: 'pending', id: 'a-000002' });
});

test('Approvals: a request dropped from the queue by the rate limit is unavailable when asked again', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  for (let i = 0; i < 5; i++) { a.ask(`k${i}`, 'rules', req(), APPROVE); await m.release({ kind: 'button', button: '允许' }); }
  a.ask('six', 'writes', req(), APPROVE);                                   // 第 6 个，正在弹
  assert.equal(a.ask('seven', 'login', req(), APPROVE).status, 'pending');   // 排在后面
  await m.release({ kind: 'timeout' });
  assert.equal(m.seen.length, 6, 'the seventh is not shown');
  assert.equal(a.ask('seven', 'login', req(), APPROVE).status, 'unavailable');
});

test('Approvals: a queued request of a kind denied in the meantime is not shown; asking again gets cooling', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  assert.equal(a.ask('k1', 'rules', req(), APPROVE).status, 'pending');
  assert.equal(a.ask('k2', 'rules', req(), APPROVE).status, 'pending');   // 同类，排在后面
  await m.release({ kind: 'button', button: '不允许' });
  assert.equal(m.seen.length, 1, 'k2 is not shown after k1 was denied');
  assert.deepEqual(a.ask('k2', 'rules', req(), APPROVE), { status: 'denied', cooling: true });
  assert.equal(m.seen.length, 1);
  c.advance(61_000);
  assert.equal(a.ask('k2', 'rules', req(), APPROVE).status, 'pending');
  assert.equal(m.seen.length, 2);
});

test('an approved entry past its ttl is asked again; one within it is still approved; an entry without a ttl never expires', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  const TTL = 5 * 60_000;
  assert.equal(a.ask('d', 'deny-open', req(), APPROVE, { ttlMs: TTL }).status, 'pending');
  assert.equal(a.ask('plain', 'rules', req(), APPROVE).status, 'pending');
  await m.release({ kind: 'button', button: '允许' });
  await m.release({ kind: 'button', button: '允许' });
  c.advance(TTL - 1);
  assert.deepEqual(a.ask('d', 'deny-open', req(), APPROVE, { ttlMs: TTL }), { status: 'approved', button: '允许' });
  c.advance(2);   // 批准之后过了 ttl 还没被 forget
  assert.equal(a.ask('d', 'deny-open', req(), APPROVE, { ttlMs: TTL }).status, 'pending', 'expired: asked again');
  assert.equal(a.stateOf('d'), 'showing');
  assert.equal(m.seen.length, 3, 'a second box for the same key');
  assert.deepEqual(a.ask('plain', 'rules', req(), APPROVE), { status: 'approved', button: '允许' });   // 没给 ttl 的不过期
});

test('claim: only an approved, unexpired key can be claimed; a claimed key asks as busy and does not show a second box', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  assert.equal(a.claim('none'), false, 'nothing to claim');
  a.ask('k', 'record', req(), APPROVE, { ttlMs: 1000 });
  assert.equal(a.claim('k'), false, 'still on screen');
  await m.release({ kind: 'button', button: '允许' });
  assert.equal(a.claim('k'), true);
  assert.equal(a.stateOf('k'), 'claimed');
  assert.equal(a.claim('k'), false, 'a second claim loses');
  for (let i = 0; i < 2; i++) assert.deepEqual(a.ask('k', 'record', req(), APPROVE, { ttlMs: 1000 }), { status: 'busy' });
  c.advance(10_000);
  assert.deepEqual(a.ask('k', 'record', req(), APPROVE, { ttlMs: 1000 }), { status: 'busy' }, 'a claimed key does not expire under its holder');
  assert.equal(m.seen.length, 1);
});

test('claim: an approval past its ttl cannot be claimed', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  a.ask('k', 'record', req(), APPROVE, { ttlMs: 1000 });
  await m.release({ kind: 'button', button: '允许' });
  c.advance(1001);
  assert.equal(a.claim('k'), false);
  assert.equal(a.stateOf('k'), 'approved');
});

test('release: a claimed key is approved again with the same answer and the same expiry; forget on a claimed key drops it; release of anything else does nothing', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  a.ask('k', 'record', req(), APPROVE, { ttlMs: 1000 });
  await m.release({ kind: 'button', button: '允许' });
  c.advance(600);
  assert.equal(a.claim('k'), true);
  c.advance(300);
  a.release('k');
  assert.deepEqual(a.ask('k', 'record', req(), APPROVE, { ttlMs: 1000 }), { status: 'approved', button: '允许' });
  c.advance(101);   // 从人点下去算 1001 ms：release 不重新计时
  assert.equal(a.ask('k', 'record', req(), APPROVE, { ttlMs: 1000 }).status, 'pending');
  a.release('k'); a.release('nope');   // 弹着的、不存在的：不动
  assert.equal(a.stateOf('k'), 'showing');
  await m.release({ kind: 'button', button: '允许' });
  assert.equal(a.claim('k'), true);
  a.forget('k');
  assert.equal(a.stateOf('k'), undefined);
  assert.equal(m.seen.length, 2);
});

test('forgetApproved leaves a claimed key alone', async () => {
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: clock().now });
  a.ask('rules:1', 'rules', req(), APPROVE);
  await m.release({ kind: 'button', button: '允许' });
  assert.equal(a.claim('rules:1'), true);
  a.forgetApproved((k) => k.startsWith('rules:'));
  assert.equal(a.stateOf('rules:1'), 'claimed');
});

test('a denied entry does not expire with the ttl', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  a.ask('d', 'deny-open', req(), APPROVE, { ttlMs: 1000 });
  await m.release({ kind: 'button', button: '不允许' });
  c.advance(10 * 60_000);
  assert.deepEqual(a.ask('d', 'deny-open', req(), APPROVE, { ttlMs: 1000 }), { status: 'denied', cooling: false });
  assert.equal(m.seen.length, 1);
});

test('the kinds deny-open, deny-writes, deny-login and borrow are accepted', () => {
  const a = new Approvals(fakeDialog(), () => {}, { now: clock().now });
  assert.equal(a.ask('x', 'deny-open', req(), APPROVE).status, 'pending');
  assert.equal(a.ask('x2', 'deny-writes', req(), APPROVE).status, 'pending');
  assert.equal(a.ask('x3', 'deny-login', req(), APPROVE).status, 'pending');
  assert.equal(a.ask('y', 'borrow', req(), APPROVE).status, 'pending');
});

test('cooling is per deny kind: a refused deny-open does not cool deny-writes or deny-login, but cools deny-open', async () => {
  const c = clock();
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: c.now });
  a.ask('o1', 'deny-open', req(), APPROVE);
  await m.release({ kind: 'button', button: '不允许' });
  c.advance(30_000);
  assert.deepEqual(a.ask('o2', 'deny-open', req(), APPROVE), { status: 'denied', cooling: true });
  assert.equal(a.ask('w1', 'deny-writes', req(), APPROVE).status, 'pending');
  assert.equal(m.seen.length, 2, 'the deny-writes box is shown');
  await m.release({ kind: 'button', button: '不允许' });
  assert.equal(a.ask('l1', 'deny-login', req(), APPROVE).status, 'pending');
  assert.equal(m.seen.length, 3);
});

test('Approvals: a different kind queued behind a denial is still shown', async () => {
  const m = manualDialog();
  const a = new Approvals(m.dialog, () => {}, { now: clock().now });
  a.ask('k1', 'rules', req(), APPROVE);
  a.ask('k2', 'writes', req(), APPROVE);
  await m.release({ kind: 'button', button: '不允许' });
  assert.equal(m.seen.length, 2);
});

test('a button named Cancel is refused: by the request check, and by Approvals before anything is shown', async () => {
  for (const name of ['Cancel', 'cancel', 'CANCEL']) {
    const r = req({ buttons: [name, '允许'], defaultButton: name });
    const d = dialogWith(() => 'button returned:允许, gave up:false\n');
    assert.equal((await d.dialog.show(r)).kind, 'unavailable');
    assert.equal(d.calls.length, 0);
    const dialog = fakeDialog();
    const a = new Approvals(dialog, () => {}, { now: clock().now });
    assert.throws(() => a.ask('k', 'rules', r, APPROVE), (e: E2kError) => e.code === 'internal');
    assert.equal(dialog.requests.length, 0);
  }
  const ok = dialogWith(() => 'button returned:取消, gave up:false\n');
  assert.equal((await ok.dialog.show(req({ buttons: ['取消', '允许'], defaultButton: '取消' }))).kind, 'button');
});

test('Approvals.ask: the default button cannot approve, and the approve buttons must be buttons of the dialog', () => {
  const dialog = fakeDialog();
  const a = new Approvals(dialog, () => {}, { now: clock().now });
  const isInternal = (e: E2kError): boolean => e.code === 'internal';
  assert.throws(() => a.ask('k', 'rules', req(), ['不允许']), isInternal);          // 默认按钮就是批准键
  assert.throws(() => a.ask('k', 'rules', req(), ['允许', '不存在']), isInternal);   // 不在按钮里
  assert.throws(() => a.ask('k', 'rules', req({ buttons: [], defaultButton: 'x' }), []), isInternal);
  assert.equal(dialog.requests.length, 0);
  assert.equal(a.ask('k', 'rules', req(), ['允许']).status, 'pending');   // 没留下半截状态
});

test('pendingError is exit 21 with a retry hint, the id of the entry, and says which dialog to click and for how long', () => {
  const c = clock();
  const a = new Approvals(manualDialog().dialog, () => {}, { now: c.now, newId: () => 'a-1b2c3d' });
  a.ask('k', 'rules', req({ title: '改规则', timeoutSec: 120 }), ['允许']);
  const e = a.pendingError('k', '改规则');
  assert.equal(e.code, 'wait-approval');
  assert.equal(exitCodeFor(e.code), 21);
  assert.equal(e.message, '等人在弹框里批准：改规则（请求 a-1b2c3d）');
  assert.equal(e.next, '请人点弹框「改规则」的「允许」，还剩 120 秒');
  assert.equal(e.approvalId, 'a-1b2c3d');
});

// ---- 待批框可见（R18） ----

function twoBoxes() {
  const c = clock();
  const m = manualDialog();
  let n = 0;
  const a = new Approvals(m.dialog, () => {}, { now: c.now, newId: () => `a-00000${++n}` });
  return { c, m, a };
}

test('pending() lists the showing and the queued box with their state; ageSec grows and expiresInSec counts down only for the showing one', () => {
  const { c, a } = twoBoxes();
  assert.deepEqual(a.pending(), []);
  a.ask('one', 'rules', req({ title: '第一个', timeoutSec: 120 }), ['允许']);
  c.advance(5_000);
  a.ask('two', 'writes', req({ title: '第二个', timeoutSec: 60 }), ['允许']);
  c.advance(7_400);
  assert.deepEqual(a.pending(), [
    { id: 'a-000001', kind: 'rules', title: '第一个', state: 'showing', ageSec: 12, expiresInSec: 108 },
    { id: 'a-000002', kind: 'writes', title: '第二个', state: 'queued', ageSec: 7, expiresInSec: null },
  ]);
  c.advance(10_000);
  const later = a.pending();
  assert.deepEqual(later.map((p) => [p.ageSec, p.expiresInSec]), [[22, 98], [17, null]]);
});

test('pending() leaves out claimed, approved and denied entries', async () => {
  const { m, a } = twoBoxes();
  a.ask('rec', 'record', req(), ['允许']);
  await m.release({ kind: 'button', button: '允许' });
  assert.deepEqual(a.pending(), [], 'approved');
  assert.equal(a.claim('rec'), true);
  assert.deepEqual(a.pending(), [], 'claimed');
  a.ask('no', 'writes', req(), ['允许']);
  await m.release({ kind: 'button', button: '不允许' });
  assert.equal(a.stateOf('no'), 'denied');
  assert.deepEqual(a.pending(), [], 'denied');
});

test('pending() carries the dialog title as the dialog was asked (no request id added) and nothing else of the request', () => {
  const { a } = twoBoxes();
  a.ask('k', 'deny-open', req({ title: 'e2k：打开不允许的域名 app.example.com', lines: ['正文一行', '正文二行'] }), ['允许']);
  const [p] = a.pending();
  assert.deepEqual(Object.keys(p!).sort(), ['ageSec', 'expiresInSec', 'id', 'kind', 'state', 'title']);
  assert.ok(!JSON.stringify(a.pending()).includes('正文'));
});

test('pendingError: message keeps the 请求 id shape run-case parses; a queued box says it is waiting in line and how many are ahead; several approve buttons join with 或', () => {
  const { c, a } = twoBoxes();
  a.ask('one', 'rules', req({ title: '第一个', timeoutSec: 120 }), ['允许']);
  a.ask('two', 'writes', req({ title: '第二个', timeoutSec: 60, buttons: ['拒绝', '只读', '可写'], defaultButton: '拒绝' }), ['只读', '可写']);
  a.ask('three', 'login', req({ title: '第三个' }), ['允许']);
  c.advance(30_000);
  const first = a.pendingError('one', '改规则');
  assert.match(first.message, /请求 (a-[0-9a-f]{6})/);
  assert.equal(first.next, '请人点弹框「第一个」的「允许」，还剩 90 秒');
  const second = a.pendingError('two', '放行写');
  assert.match(second.message, /^等人在弹框里批准：放行写（请求 a-[0-9a-f]{6}）$/);
  assert.equal(second.next, '请人点弹框「第二个」的「只读」或「可写」，它在排队，前面还有 1 个框');
  assert.equal(second.approvalId, 'a-000002');
  assert.equal(a.pendingError('three', 'x').next, '请人点弹框「第三个」的「允许」，它在排队，前面还有 2 个框');
});

test('pendingError: a box with no approving button (it can only be refused) says so instead of naming a button', () => {
  const { a } = twoBoxes();
  a.ask('k', 'rules', req({ title: '太长', buttons: ['拒绝'], defaultButton: '拒绝' }), []);
  assert.equal(a.pendingError('k', 'x').next, '请人看弹框「太长」，它没有批准按钮，只能拒绝，还剩 30 秒');
});

test('pendingError: a key that is not waiting any more is an internal error, not a made-up message', () => {
  const { a } = twoBoxes();
  assert.throws(() => a.pendingError('nope', 'x'), (e: E2kError) => e.code === 'internal');
});

// ---- 没有经协议批准的路 ----

test('the protocol has no approval method', () => {
  assert.ok(METHODS.length >= 6);
  for (const m of METHODS) assert.ok(!/approv/i.test(m), m);
  for (const name of ['approve', 'approvals', 'approval.grant', 'approvals.approve', 'approve.begin']) {
    assert.throws(() => parseRequest(JSON.stringify({ v: 1, id: 'a1', method: name, params: {} })), isUsage, name);
  }
});
