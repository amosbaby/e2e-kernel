import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { main } from '../../src/cli/main.ts';
import { makeSend, saveCase } from '../../src/cli/commands.ts';
import { runDoctor } from '../../src/cli/doctor.ts';
import { formatClose, formatOpen, formatStatus, formatStep } from '../../src/cli/format.ts';
import type { Io } from '../../src/cli/main.ts';
import { headlessDialog, noDialog } from '../../src/kernel/approval.ts';
import { startKernel } from '../../src/kernel/server.ts';
import type { KernelHandle, StatusResult } from '../../src/kernel/server.ts';
import type { Driver } from '../../src/driver/types.ts';
import { call } from '../../src/shared/client.ts';
import { E2kError } from '../../src/shared/errors.ts';
import type { Home } from '../../src/shared/paths.ts';
import { MAX_OPS_BYTES, PROTOCOL_FEATURES } from '../../src/shared/protocol.ts';
import type { Response } from '../../src/shared/protocol.ts';
import { readBuildInfo, repoRootDir } from '../../src/shared/version.ts';
import type { OpenResult } from '../../src/shared/protocol.ts';
import { FakeDriver } from '../support/fake-driver.ts';
import type { FakePageSpec } from '../support/fake-driver.ts';
import { hangingDriver } from '../support/hanging-driver.ts';
import { makeTmpHome } from '../support/tmp-home.ts';
import { answeringDeny, approving, choosingMode, choosingModeOnly, denying, fakeDialog } from '../support/fake-dialog.ts';
import { ApprovalStore } from '../../src/kernel/approval-store.ts';
import { prepareProfileDir, recordBrowserBinding, recordLogin } from '../../src/kernel/profiles.ts';
import { approveRulesFile } from '../support/approve-rules.ts';
import { noFocus } from '../../src/kernel/focus.ts';

// 一个不能出现在任何输出里的值：运行时拼出来，不写成字面量。
const secret = ['pw', 'Zq7', 'x91', 'Lk'].join('-');

const HOME_PAGE: FakePageSpec = {
  snapshot: '- button "Add" [ref=e2]',
  elements: { e2: {}, '#status': { text: 'Added' }, '#gone': { failWith: 'not-found' }, '#pw': { password: true },
    '#amb': { failWith: 'other', hints: ['2 matches', `1) 可写 #amb >> nth=0 · button @(1,2 3x4) "Save${String.fromCharCode(0x1b)}[2K"`] } },
};

// 页面能控制的文字里夹带终端控制序列：ESC[2K ESC[1A（清行并上移）、OSC 52（写剪贴板，以 BEL 结尾）、C1 的单字符 CSI。
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const C1_CSI = String.fromCharCode(0x9b);
const REPAINT = `fake${ESC}[2K${ESC}[1A${C1_CSI}31m`;
const OSC52 = `${ESC}]52;c;aGk=${BEL}`;
const HOSTILE_PAGE: FakePageSpec = {
  title: `title${ESC}[2K`,
  snapshot: `- text "snap${ESC}[1A"`,
  elements: { '#status': { text: REPAINT } },
  console: [{ level: 'log', text: `clip${OSC52}` }],
};

function pages(): Record<string, FakePageSpec> {
  return {
    'http://localhost:5173/hostile': HOSTILE_PAGE,
    'http://localhost:5173/': HOME_PAGE,
    'http://localhost:5173/down': { gotoFailWith: 'timeout' },
    'http://localhost:5173/login-down': { gotoFailWith: 'other' },
    'http://localhost:5173/wall': { snapshot: '- textbox "Password"', passwordField: true,
      elements: { '#status': { text: 'Added' }, '#gone': { failWith: 'not-found' } } },
  };
}

const kernelTmp = makeTmpHome();                 // 这个文件的内核用的 home
const empty = makeTmpHome();                 // 没有内核在跑的 home
const freshTmp = makeTmpHome();              // 给 start 用的 home
delete kernelTmp.env.E2K_INSIGHTS;   // 开发者 shell 里设的 E2K_INSIGHTS 不影响这个文件：内核和 CLI 都按「开」起
const env = kernelTmp.env;
const insightsOff: NodeJS.ProcessEnv = { ...kernelTmp.env, E2K_INSIGHTS: 'off' };   // 这个 CLI 不要建议（内核那边是开的：关不关由 CLI 这一侧把建议去掉）
const emptyEnv = empty.env;
const freshEnv = freshTmp.env;
const fresh: Home = freshTmp.home;
const fake = new FakeDriver({ pages: pages() });
let k: KernelHandle;

before(async () => {
  k = await startKernel({ focus: noFocus, insights: true, home: kernelTmp.home, driver: fake, dialog: fakeDialog(choosingModeOnly('默认')) });   // 登录前问模式的框回「默认」；别的框弹不出
});

after(async () => {
  await k.stop();
  for (const t of [kernelTmp, empty, freshTmp]) t.cleanup();
});

interface TestIo extends Io { outText(): string; errText(): string; fireStopSignal(): void; exits: number[]; clockLog: { slept: number[]; elapsed(): number } }

// 收集输出的测试替身。stdinText 不给时，读标准输入得到空串。
test('start --headless: headless browser, headlessDialog, noFocus, and the kernel reports it; plain start asks for none of it', async () => {
  for (const flag of [true, false]) {
    const seen: Parameters<NonNullable<Io['startKernel']>>[0][] = [];
    const drivers: (boolean | undefined)[] = [];
    const t = io({ env: freshEnv, makeDriver: async (_b, o) => { drivers.push(o?.headless); return new FakeDriver({ pages: {} }); },
      startKernel: async (ko) => { seen.push(ko); return startKernel({ ...ko, focus: noFocus, dialog: ko.dialog ?? fakeDialog() }); } });
    const done = main(flag ? ['start', '--headless'] : ['start'], t);
    await until(() => existsSync(fresh.socket));
    if (flag) {
      const st = await call(fresh, 'status', {});
      assert.ok(st.ok && (st.result as { headless?: boolean }).headless === true);
    }
    t.fireStopSignal();
    assert.equal(await done, 0);
    assert.deepEqual(drivers, flag ? [true] : [undefined]);
    assert.equal(seen[0]!.headless, flag ? true : undefined);
    assert.equal(seen[0]!.dialog, flag ? headlessDialog : undefined);
    assert.equal(/--headless/.test(t.outText()), flag);
  }
});

function io(o: { env?: NodeJS.ProcessEnv; isTTY?: boolean; stdinText?: string; makeDriver?: Io['makeDriver']; startKernel?: Io['startKernel'];
  readAll?: (maxBytes: number) => Promise<string>; onSleep?: (n: number) => void; managerName?: () => Promise<string | null> } = {}): TestIo {
  const out: string[] = [];
  const err: string[] = [];
  const stops: (() => void)[] = [];
  const exits: number[] = [];
  const text = o.stdinText ?? '';
  // 假时钟：sleep 只让出一小会儿（好让内核后台的弹框落定），并把假时间拨前 ms；测试从不真等 2 秒。
  let fakeNow = 0;
  const slept: number[] = [];
  return {
    clock: { now: () => fakeNow, sleep: async (ms) => { slept.push(ms); o.onSleep?.(slept.length); await sleep(10); fakeNow += ms; } },
    clockLog: { slept, elapsed: () => fakeNow },
    out: (s) => { out.push(s); },
    err: (s) => { err.push(s); },
    env: o.env ?? env,
    selfCmd: 'node bin/e2k.js',
    stdin: {
      isTTY: o.isTTY ?? true,
      readLine: async () => text.split('\n')[0] ?? '',
      readAll: o.readAll ?? (async (maxBytes) => {
        if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new E2kError('usage', 'standard input is too long');
        return text;
      }),
    },
    makeDriver: o.makeDriver ?? (async () => new FakeDriver({ pages: pages() })),
    managerName: o.managerName ?? (async () => 'Aqua'),   // doctor 不去问真的 launchctl
    startKernel: o.startKernel ?? ((ko) => startKernel({ focus: noFocus, dialog: fakeDialog(), ...ko })),   // start 命令也不用真的对话框
    onStopSignal: (cb) => { stops.push(cb); },
    exit: (code) => { exits.push(code); },
    exits,
    outText: () => out.join('\n'),
    errText: () => err.join('\n'),
    fireStopSignal: () => { for (const cb of stops) cb(); },
  };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(10);
  }
}

test('kernel not running: exit 22 and the command that starts the kernel', async () => {
  const t = io({ env: emptyEnv });
  assert.equal(await main(['open', 'http://localhost:5173/'], t), 22);
  assert.match(t.errText(), /node bin\/e2k\.js start/);
});

test('--version and help', async () => {
  const v = io(); assert.equal(await main(['--version'], v), 0); assert.equal(v.outText(), '0.1.0');
  const h = io(); assert.equal(await main(['help'], h), 0); assert.match(h.outText(), /open <url>/); assert.match(h.outText(), /step .*--keep-going/); assert.match(h.outText(), /--allow/);
  assert.ok(!/approve/.test(h.outText()));
  assert.match(h.outText(), /退出码：.*10 .*11 .*20 .*22/);   // 退出码一行要列到 20 和 22
  assert.equal(await main([], io()), 2);
});

test('open prints the session id and snapshot; --json prints one JSON object', async () => {
  const t = io(); assert.equal(await main(['open', 'http://localhost:5173/', '--viewport', '1280x800', '--name', 'orders'], t), 0);
  assert.match(t.outText(), /s-[0-9a-f]{6}/); assert.ok(t.outText().includes('[ref=e2]'));
  const j = io(); await main(['open', 'http://localhost:5173/', '--json'], j);
  assert.equal(JSON.parse(j.outText()).mode, 'default');
});

test('open --touch goes through, and the help text lists it', async () => {
  const t = io(); assert.equal(await main(['open', 'http://localhost:5173/', '--touch', '--json'], t), 0);
  assert.equal(JSON.parse(t.outText()).mode, 'default');
  const h = io(); assert.equal(await main(['help'], h), 0); assert.match(h.outText(), /open <url> .*--touch/);
});

test('open --no-snapshot: --json has no snapshot key, the text output has no tree, the help lists it; --no-snapshot=1 is a usage error', async () => {
  const j = io(); assert.equal(await main(['open', 'http://localhost:5173/', '--no-snapshot', '--json'], j), 0);
  const r = JSON.parse(j.outText()) as OpenResult; assert.ok(!('snapshot' in r));
  const t = io(); assert.equal(await main(['open', 'http://localhost:5173/', '--no-snapshot'], t), 0);
  assert.match(t.outText(), /s-[0-9a-f]{6}/); assert.ok(!t.outText().includes('[ref=e2]')); assert.ok(!t.outText().includes('undefined'));
  assert.equal(await main(['open', 'http://localhost:5173/', '--no-snapshot=1'], io()), 2);
  const h = io(); assert.equal(await main(['help'], h), 0); assert.match(h.outText(), /open <url> .*--no-snapshot/);
  await call(kernelTmp.home, 'close', { session: r.session });
});

test('formatOpen prints no tree when the reply has no snapshot (open --no-snapshot, or a reply from before the key)', () => {
  const open = { session: 's-1', name: 'n', url: 'http://localhost/', title: 't', mode: 'default', runDir: '/r', blocked: null, next: null, profile: 'default', borrowed: false, identity: null } as const;
  const out = formatOpen(open);
  assert.ok(!out.includes('undefined') && !out.endsWith('\n') && !out.includes('\n\n'), out);
  assert.ok(formatOpen({ ...open, snapshot: '- tree' }).endsWith('- tree'));
});

test('open --record takes no value (--record=1 is a usage error, nothing is sent), and the help text lists it', async () => {
  assert.equal(await main(['open', 'http://localhost:5173/', '--record=1'], io()), 2);
  const h = io(); assert.equal(await main(['help'], h), 0); assert.match(h.outText(), /open <url> .*--record/);
});

test('formatOpen and formatClose print what was recorded and every warning, and nothing when there is no record', () => {
  const open = { session: 's-1', name: 'n', url: 'http://localhost/', title: 't', mode: 'default', runDir: '/r', snapshot: '', blocked: null, next: null, profile: 'default', borrowed: false, identity: null } as const;
  assert.ok(!formatOpen(open).includes('录制'));
  const out = formatOpen({ ...open, record: { level: 'trace', video: 'video.webm', trace: 'trace.zip', warnings: ['视频没有开始录：x'] } });
  assert.match(out, /录制中：视频、trace（范围 trace）/);
  assert.match(out, /录制警告：视频没有开始录：x/);
  const close = { session: 's-1', runDir: '/r', reportPath: '/r/report.html', resultPath: '/r/result.json', tallies: { ok: 0, match: 0, mismatch: 0, failed: 0, notRun: 0 }, consistency: 'ok', exit: 0 } as const;
  assert.ok(!formatClose(close).includes('录制'));
  assert.match(formatClose({ ...close, record: { level: 'video', video: null, trace: null, warnings: [] } }), /录制：没有录成（范围 video）/);
});

test('open --readonly is passed to the kernel (mode read-only), shown in the text output, and listed in help', async () => {
  const j = io(); assert.equal(await main(['open', 'http://localhost:5173/', '--readonly', '--json'], j), 0);
  const r = JSON.parse(j.outText()) as OpenResult; assert.equal(r.mode, 'readonly');
  const t = io(); assert.equal(await main(['open', 'http://localhost:5173/', '--readonly'], t), 0);
  assert.match(t.outText(), /模式 readonly/);
  assert.equal(await main(['open', 'http://localhost:5173/', '--readonly=1'], io()), 2);
  const h = io(); assert.equal(await main(['help'], h), 0); assert.match(h.outText(), /open <url> .*--readonly/);
  await call(kernelTmp.home, 'close', { session: r.session });
});

test('step text output prints each notice on its own line; a reply without notices (older kernel) prints none', () => {
  const base = { session: 's-aaaaaa', results: [], tallies: { ok: 0, match: 0, mismatch: 0, failed: 0, notRun: 0 }, exit: 0 as const, blocked: null, next: null };
  const out = formatStep({ ...base, writesBlocked: 2, notices: ['本批被拦 2 条写（只读模式），详见报告', '规则文件有错：甲\n乙'] });
  assert.deepEqual(out.split('\n').slice(1), ['提示：本批被拦 2 条写（只读模式），详见报告', '提示：规则文件有错：甲\\n乙']);
  assert.ok(!formatStep(base as never).includes('提示'));
});

test('step text output ends an op line with its duration; a not-run op and a reply from an older kernel (no ms) have none', () => {
  const tallies = { ok: 2, match: 0, mismatch: 0, failed: 0, notRun: 1 };
  const base = { session: 's-aaaaaa', tallies, exit: 11 as const, blocked: null, next: null, writesBlocked: 0, notices: [] };
  const done = { index: 0, op: 'click' as const, outcome: 'ok' as const, seq: 1, ms: 42, atMs: 7 };
  const out = formatStep({ ...base, results: [done, { ...done, index: 1, op: 'hover', outcome: 'not-run', seq: 2, ms: 0, atMs: 49 }] });
  assert.deepEqual(out.split('\n').slice(1), ['#1 序号1 click 完成 (42ms)', '#2 序号2 hover 未执行']);
  const old = formatStep({ ...base, results: [{ index: 0, op: 'click', outcome: 'ok', seq: 1 } as never] });
  assert.equal(old.split('\n')[1], '#1 序号1 click 完成');
});

test('step text output puts start time and duration after a network line; a summary from an older kernel has neither', () => {
  const base = { session: 's-aaaaaa', tallies: { ok: 1, match: 0, mismatch: 0, failed: 0, notRun: 0 }, exit: 0 as const, blocked: null, next: null, writesBlocked: 0, notices: [] };
  const sum = { id: 'n1', method: 'POST', url: 'http://localhost/api', status: 201, resourceType: 'fetch', opSeq: 1, startMs: 120, durationMs: 35, pagePath: '/p' };
  const out = formatStep({ ...base, results: [{ index: 0, op: 'network', outcome: 'ok', seq: 2, ms: 1, atMs: 9, output: [sum, { ...sum, id: 'n2', status: null, durationMs: null }] }] });
  assert.deepEqual(out.split('\n').slice(2), ['  POST 201 http://localhost/api fetch +120ms 35ms page=/p', '  POST - http://localhost/api fetch +120ms - page=/p']);
  const { id, method, url, status, resourceType } = sum;
  const old = formatStep({ ...base, results: [{ index: 0, op: 'network', outcome: 'ok', seq: 2, ms: 1, atMs: 9, output: [{ id, method, url, status, resourceType }] as never }] });
  assert.equal(old.split('\n')[2], '  POST 201 http://localhost/api fetch');
});

test('step text output prints the page path and the variable names with their types for a network line; neither when absent, escaped like other fields', () => {
  const base = { session: 's-aaaaaa', tallies: { ok: 1, match: 0, mismatch: 0, failed: 0, notRun: 0 }, exit: 0 as const, blocked: null, next: null, writesBlocked: 0, notices: [] };
  const sum = { id: 'n1', method: 'POST', url: 'http://localhost/api', status: 200, resourceType: 'fetch', opSeq: 1, startMs: 5, durationMs: 7, pagePath: '/orders', vars: { id: 'str', limit: 'num' } as Record<string, string> };
  const none = { ...sum, id: 'n2', pagePath: null, vars: undefined };
  const evil = { ...sum, id: 'n3', pagePath: '/a\nb', vars: { 'x\ny': 'obj' } };
  const out = formatStep({ ...base, results: [{ index: 0, op: 'network', outcome: 'ok', seq: 2, ms: 1, atMs: 9, output: [sum, none, evil] as never }] });
  assert.deepEqual(out.split('\n').slice(2), [
    '  POST 200 http://localhost/api fetch +5ms 7ms page=/orders vars=id:str,limit:num',
    '  POST 200 http://localhost/api fetch +5ms 7ms',
    '  POST 200 http://localhost/api fetch +5ms 7ms page=/a\\nb vars=x\\ny:obj',
  ]);
});

test('open on a broken rules file is refused with exit 2 and a pointer to rule list; fixing the file lets it through', async () => {
  await withRules(GOOD_RULES, async (h) => {
    const dialog = fakeDialog(approving);
    const kk = await startKernel({ focus: noFocus, home: h.home, driver: new FakeDriver({ pages: pages() }), dialog });
    try {
      writeFileSync(h.home.rulesFile, '{"version":1,"rules":null}');
      const t = io({ env: h.env }); assert.equal(await main(['open', 'http://localhost:5173/'], t), 2);
      assert.match(t.errText(), /规则文件有错/); assert.match(t.errText(), /rule list/);
      assert.equal(dialog.requests.length, 0, 'a broken file never reaches the approval dialog');
      writeFileSync(h.home.rulesFile, GOOD_RULES);
      const first = io({ env: h.env }); assert.equal(await main(['open', 'http://localhost:5173/'], first), 21);   // 改过的规则要人批准
      assert.match(first.errText(), /等人在弹框里批准：域名规则的改动/);
      assert.equal(await main(['open', 'http://localhost:5173/'], io({ env: h.env })), 0);   // 人点了批准，原样重试
      assert.equal(dialog.requests.length, 1);
    } finally { await kk.stop(); }
  });
});

test('open exits 20 on a login wall and prints the full hint; a normal page exits 0', async () => {
  const t = io(); assert.equal(await main(['open', 'http://localhost:5173/wall'], t), 20);
  assert.match(t.outText(), /^等登录：页面停在登录页（有可见的密码框）：请人运行 login http:\/\/localhost:5173\/wall 登录后重试；若这是预期页面（如修改密码页）可忽略。会话仍开着，用完请 close$/m);
  const j = io(); assert.equal(await main(['open', 'http://localhost:5173/wall', '--json'], j), 20);
  assert.equal(JSON.parse(j.outText()).blocked, 'login');
  assert.equal(await main(['open', 'http://localhost:5173/'], io()), 0);
});

test('open exits 11 when the first navigation fails', async () => {
  assert.equal(await main(['open', 'http://localhost:5173/down'], io()), 11);
});

test('--json errors are one JSON line with the error', async () => {
  const t = io(); assert.equal(await main(['open', 'http://localhost:5173/down', '--json'], t), 11);
  const lines = t.outText().split('\n');
  assert.equal(lines.length, 1); assert.equal(JSON.parse(lines[0] as string).error.code, 'action-failed');
  const n = io({ env: emptyEnv }); assert.equal(await main(['status', '--json'], n), 22);
  assert.match(JSON.parse(n.outText()).error.next, /node bin\/e2k\.js start/);
});

describe('with a session', () => {
  let sid: string;
  beforeEach(async () => {
    const r = await call(kernelTmp.home, 'open', { url: 'http://localhost:5173/' });
    assert.ok(r.ok); sid = (r.result as OpenResult).session;
  });

  test('step exit codes: 0, 10 on mismatch, 11 on execution failure, 11 wins', async () => {
    assert.equal(await main(['step', sid, '[{"op":"click","target":"e2"}]'], io()), 0);
    const t = io(); assert.equal(await main(['step', sid, '[{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Nope"}]'], t), 10);
    assert.match(t.outText(), /不符 实测=Added 期望=Nope/);
    assert.equal(await main(['step', sid, '[{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Nope"},{"op":"click","target":"#gone"},{"op":"snapshot"}]'], io()), 11);
  });

  test('step exit 20 on a login wall beats 11 and 10, and the output says what to do', async () => {
    const wall = await call(kernelTmp.home, 'open', { url: 'http://localhost:5173/wall' });
    assert.ok(wall.ok); const wsid = (wall.result as OpenResult).session;
    const t = io(); assert.equal(await main(['step', wsid, '[{"op":"snapshot"}]'], t), 20);
    assert.match(t.outText(), /等登录：页面停在登录页（有可见的密码框）：请人运行 login http:\/\/localhost:5173\/wall 登录后重试；若这是预期页面（如修改密码页）可忽略。会话仍开着，用完请 close/);
    const mismatch = io();
    assert.equal(await main(['step', wsid, '[{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Nope"}]'], mismatch), 20);
    assert.match(mismatch.outText(), /不符 1/);
    const mixed = io();
    assert.equal(await main(['step', wsid, '[{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Nope"},{"op":"click","target":"#gone"},{"op":"snapshot"}]'], mixed), 20);
    assert.match(mixed.outText(), /执行失败 1/);
  });

  test('step text output: tallies line, one line per op, read output indented', async () => {
    const t = io();
    assert.equal(await main(['step', sid, '[{"op":"snapshot"},{"op":"click","target":"#gone"},{"op":"click","target":"e2"}]'], t), 11);
    const lines = t.outText().split('\n');
    assert.equal(lines[0], `${sid} 相符 0 / 不符 0 / 执行失败 1 / 未执行 1`);
    assert.match(lines[1] as string, /^#1 序号\d+ snapshot 完成 \(\d+ms\)$/);
    assert.equal(lines[2], '  - button "Add" [ref=e2]');
    assert.match(lines[3] as string, /^#2 序号\d+ click 执行失败 \S.* shots\/\d\d\.jpg \(\d+ms\)$/);
    assert.match(lines[4] as string, /^#3 序号\d+ click 未执行$/);
    const seqs = lines.map((l) => /^#\d 序号(\d+) /.exec(l)?.[1]).filter((x) => x !== undefined).map(Number);
    assert.deepEqual(seqs, [seqs[0], seqs[0]! + 1, seqs[0]! + 2]);
  });

  test('step --keep-going is passed to the kernel: later ops still run after a failure; without it they do not', async () => {
    const ops = '[{"op":"click","target":"#gone"},{"op":"snapshot"},{"op":"click","target":"e2"}]';
    const t = io(); assert.equal(await main(['step', sid, ops, '--keep-going'], t), 11);
    assert.match(t.outText().split('\n')[0] as string, /执行失败 1 \/ 未执行 0$/);
    assert.ok(!t.outText().includes('未执行 click'));
    const j = io(); assert.equal(await main(['step', sid, ops, '--keep-going', '--json'], j), 11);
    assert.deepEqual((JSON.parse(j.outText()).results as { outcome: string }[]).map((r) => r.outcome), ['failed', 'ok', 'ok']);
    const d = io(); assert.equal(await main(['step', sid, ops, '--json'], d), 11);
    assert.deepEqual((JSON.parse(d.outText()).results as { outcome: string }[]).map((r) => r.outcome), ['failed', 'not-run', 'not-run']);
    assert.equal(await main(['step', sid, '--stdin', '--keep-going'], io({ stdinText: ops })), 11);
    assert.equal(await main(['step', sid, ops, '--keep-going=1'], io()), 2);
  });

  test('step text output: hints of a failed op follow it, indented, one per line', async () => {
    const t = io();
    assert.equal(await main(['step', sid, '[{"op":"click","target":"#amb"},{"op":"click","target":"e2"}]'], t), 11);
    const lines = t.outText().split('\n');
    assert.match(lines[1] as string, /^#1 序号\d+ click 执行失败 /);
    assert.equal(lines[2], '  2 matches'); assert.equal(lines[3], '  1) 可写 #amb >> nth=0 · button @(1,2 3x4) "Save\\x1b[2K"');
    assert.match(lines[4] as string, /^#2 序号\d+ click 未执行$/);
    assert.ok(!t.outText().includes(ESC), 'a control character in a hint is shown, not sent to the terminal');
  });

  test('a step on a session that is busy exits 2 (busy)', async () => {
    const first = main(['step', sid, '[{"op":"wait","for":{"ms":300}}]'], io());
    await sleep(50);
    const t = io();
    assert.equal(await main(['step', sid, '[{"op":"snapshot"}]'], t), 2);
    assert.match(t.errText(), /错误（busy）/);
    assert.equal(await first, 0);
  });

  test('step --stdin reads the ops; oversized or ambiguous input is a usage error', async () => {
    assert.equal(await main(['step', sid, '--stdin'], io({ stdinText: '[{"op":"snapshot"}]' })), 0);
    assert.equal(await main(['step', sid, '--stdin'], io({ stdinText: '[' + ' '.repeat(MAX_OPS_BYTES) + ']' })), 2);
    assert.equal(await main(['step', sid, '[' + ' '.repeat(MAX_OPS_BYTES) + ']'], io()), 2);
    assert.equal(await main(['step', sid, '[{"op":"snapshot"}]', '--stdin'], io({ stdinText: '[]' })), 2);
    assert.equal(await main(['step', sid], io()), 2);
  });

  test('MAX_OPS_BYTES is enforced by the CLI itself and nothing reaches the kernel', async () => {
    const before = fake.calls.length;
    // 不守约定的标准输入：超长也照样交回来。CLI 自己还要再查一遍长度。
    const sloppy = io({ readAll: async () => '[' + ' '.repeat(MAX_OPS_BYTES) + '{"op":"snapshot"}]' });
    assert.equal(await main(['step', sid, '--stdin'], sloppy), 2);
    assert.match(sloppy.errText(), new RegExp(String(MAX_OPS_BYTES)));
    const multiByte = '[{"op":"fill","target":"e2","value":"' + 'é'.repeat(MAX_OPS_BYTES / 2) + '"}]';   // 字符数不超、字节数超
    assert.equal(await main(['step', sid, multiByte], io()), 2);
    assert.equal(fake.calls.length, before);
  });

  test('close passes the verdict; undetermined needs --because', async () => {
    assert.equal(await main(['close', sid, '--verdict', 'undetermined'], io()), 2);
    const t = io(); assert.equal(await main(['close', sid, '--verdict', 'exists', '--because', '复现了', '--not-done', '["没查分页"]'], t), 0);
    assert.match(t.outText(), /report\.html/);
  });

  test('close reports a verdict that conflicts with the record', async () => {
    assert.equal(await main(['step', sid, '[{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Nope"}]'], io()), 10);
    const t = io({ env: insightsOff }); assert.equal(await main(['close', sid, '--verdict', 'pass', '--findings', '[{"claim":"a","basis":"b"}]', '--not-done', '["x"]'], t), 10);
    assert.match(t.outText(), /结论与记录不一致\n原因：有不符的断言；agent 自己列了没做的事$/);   // 建议关了：输出就停在原因这一行
  });

  test('close with insights on adds the advice line after the conflict reason, and only that line', async () => {
    assert.equal(await main(['step', sid, '[{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Nope"}]'], io()), 10);
    const t = io(); assert.equal(await main(['close', sid, '--verdict', 'pass', '--findings', '[{"claim":"a","basis":"b"}]', '--not-done', '["x"]'], t), 10);
    assert.match(t.outText(), /结论与记录不一致\n原因：有不符的断言；agent 自己列了没做的事\n建议：结论和记录不一致（2 项）：[^\n]+$/);
  });

  test('close --json carries the conflict reasons', async () => {
    assert.equal(await main(['step', sid, '[{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Nope"}]'], io()), 10);
    const j = io(); assert.equal(await main(['close', sid, '--verdict', 'pass', '--json'], j), 10);
    assert.deepEqual(JSON.parse(j.outText()).conflicts, ['mismatch']);
  });

  test('close with no conflict prints no reason line', async () => {
    const t = io(); assert.equal(await main(['close', sid, '--verdict', 'pass'], t), 0);
    assert.ok(!t.outText().includes('原因'));
  });

  test('close --superseded is passed through: recovered failures do not make a pass conflict', async () => {
    assert.equal(await main(['step', sid, '[{"op":"click","target":"#gone"},{"op":"click","target":"e2"}]', '--keep-going'], io()), 11);
    const t = io(); const out = await main(['close', sid, '--verdict', 'pass', '--superseded', '[{"failed":1,"by":2}]'], t);
    assert.equal(out, 0, t.errText()); assert.ok(!/结论与记录不一致/.test(t.outText()));
  });

  test('close --superseded with a pair the record does not support is a usage error and the session stays open', async () => {
    assert.equal(await main(['step', sid, '[{"op":"click","target":"e2"}]'], io()), 0);
    const t = io(); assert.equal(await main(['close', sid, '--superseded', '[{"failed":1,"by":2}]'], t), 2);
    assert.ok(t.errText().length > 0);
    const again = io(); assert.equal(await main(['close', sid, '--verdict', 'pass'], again), 0);
  });

  test('a finding with verdict fail under a pass verdict is reported as a conflict', async () => {
    const t = io({ env: insightsOff });
    assert.equal(await main(['close', sid, '--verdict', 'pass', '--findings', '[{"claim":"a","basis":"b","verdict":"fail"}]'], t), 0);
    assert.match(t.outText(), /结论与记录不一致\n原因：有一条结论的判定是不通过$/);
  });

  test('a refused password fill is an execution failure (11) and the value is never printed', async () => {
    const ops = JSON.stringify([{ op: 'fill', target: '#pw', value: secret }]);
    const t = io(); assert.equal(await main(['step', sid, ops], t), 11);
    const j = io(); assert.equal(await main(['step', sid, ops, '--json'], j), 11);
    for (const x of [t, j]) assert.ok(!(x.outText() + x.errText()).includes(secret));
  });

  test('usage errors exit 2', async () => {
    for (const argv of [['nope'], ['open'], ['open', 'ftp://localhost/'], ['open', 'http://localhost/', '--viewport', '10x10'],
      ['step', sid, 'not json'], ['step', 'bad-id', '[]'], ['open', 'http://localhost/', '--allow', 'POST /x']])
      assert.equal(await main(argv, io()), 2, argv.join(' '));
  });

  test('usage errors never echo what was given', async () => {
    const cases: string[][] = [
      ['step', sid, `[{"op":"fill","target":"e2","value":"${secret}"`],                // 不是合法 JSON
      ['step', sid, secret],                                                            // JSON.parse 的消息会带上原文
      ['close', sid, '--not-done', secret],
      ['step', sid, `[{"op":"fill","target":"e2","value":"${secret}","extra":1}]`],
      ['open', `http://user:${secret}@localhost/`],
      ['open', 'http://localhost/', `--${secret}=1`],
      ['open', 'http://localhost/', '--name', secret.toUpperCase()],
      ['status', secret],
      [secret],
      ['close', sid, '--findings', `[{"claim":"${secret}"`],
      ['close', sid, '--superseded', `[{"failed":"${secret}"`],                       // 不是合法 JSON
      ['close', sid, '--superseded', secret],
      ['close', sid, '--superseded', `[{"failed":1,"by":"${secret}","extra":3}]`],            // 多余的键
      ['close', sid, '--superseded', `{"failed":1,"by":"${secret}"}`],                  // 不是数组
      ['close', sid, '--findings', `[{"claim":"a","basis":"b","verdict":"${secret}"}]`],
    ];
    for (const argv of cases) {
      const t = io(); assert.equal(await main(argv, t), 2, argv.join(' '));
      const all = t.outText() + t.errText();
      assert.ok(!all.includes(secret) && !all.includes(secret.toUpperCase()), argv.join(' '));
      assert.ok(t.errText().length > 0);
    }
  });
});

test('formatClose prints a fixed text for a reason it does not know, never the raw value', () => {
  const base = { session: 's-a41f00', runDir: '/r', reportPath: '/r/report.html', resultPath: '/r/result.json',
    tallies: { ok: 0, match: 0, mismatch: 1, failed: 0, notRun: 0 }, consistency: 'conflict' as const, exit: 10 as const };
  const odd = [secret, 'constructor', 'toString', 7] as unknown as NonNullable<Parameters<typeof formatClose>[0]['conflicts']>;
  const out = formatClose({ ...base, conflicts: odd });
  assert.ok(out.endsWith('原因：未知原因；未知原因；未知原因；未知原因'), out);
  assert.ok(!out.includes(secret));
  assert.ok(!formatClose({ ...base, conflicts: [] }).includes('原因'));
  assert.ok(!formatClose({ ...base }).includes('原因'));
});

test('this build has no approve command; rule, run and save-case without arguments are usage errors', async () => {
  for (const c of ['approve', 'rule', 'run', 'save-case']) assert.equal(await main([c], io()), 2, c);
});

test('start without a terminal runs until the stop signal', async () => {
  const t = io({ isTTY: false, env: freshEnv }); const done = main(['start'], t);
  await until(() => existsSync(fresh.socket)); t.fireStopSignal();
  assert.equal(await done, 0); assert.ok(!existsSync(fresh.socket)); assert.ok(!existsSync(fresh.pidFile));
});

test('there is no approve command, and no start option that approves anything', async () => {
  const t = io();
  assert.equal(await main(['approve'], t), 2);
  assert.equal(await main(['approve', 'a-123456'], t), 2);
  for (const opt of ['--approve', '--auto-approve', '--yes', '--dialogs']) assert.equal(await main(['start', opt], io({ env: freshEnv })), 2, opt);
  const help = io(); await main(['help'], help);
  assert.ok(!/approve/i.test(help.outText()));
  assert.match(help.outText(), /start \[--no-dialogs\]/);
  assert.match(help.outText(), /21 等人在弹框里批准（原样重试）/);
});

test('start --no-dialogs hands the kernel noDialog; plain start leaves the default dialog alone', async () => {
  for (const flag of [true, false]) {
    const seen: Parameters<NonNullable<Io['startKernel']>>[0][] = [];
    const t = io({ env: freshEnv, startKernel: async (ko) => { seen.push(ko); return startKernel({ focus: noFocus, dialog: fakeDialog(), ...ko }); } });
    const done = main(flag ? ['start', '--no-dialogs'] : ['start'], t);
    await until(() => existsSync(fresh.socket)); t.fireStopSignal();
    assert.equal(await done, 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.dialog, flag ? noDialog : undefined);
    assert.equal(/--no-dialogs/.test(t.outText()), flag);
    assert.ok(!existsSync(fresh.socket));
  }
});

test('start and doctor hand makeDriver the browser the person chose: flags first, environment as the fallback, nothing when neither is given', async () => {
  const chosen = async (args: string[], envExtra: NodeJS.ProcessEnv = {}) => {
    const seen: unknown[] = [];
    const t = io({ env: { ...freshEnv, ...envExtra }, makeDriver: async (b) => { seen.push(b); return new FakeDriver({ pages: pages() }); },
      startKernel: async (ko) => startKernel({ focus: noFocus, dialog: fakeDialog(), ...ko }) });
    if (args[0] === 'start') {
      const done = main(args, t);
      await until(() => existsSync(fresh.socket)); t.fireStopSignal();
      assert.equal(await done, 0);
    } else {
      await main(args, t);
    }
    return seen;
  };
  assert.deepEqual(await chosen(['start']), [undefined]);
  assert.deepEqual(await chosen(['start', '--browser', 'ego-lite']), [{ preset: 'ego-lite' }]);
  assert.deepEqual(await chosen(['start', '--browser-path', '/opt/x/browser']), [{ path: '/opt/x/browser' }]);
  assert.deepEqual(await chosen(['start'], { E2K_BROWSER: 'ego-lite' }), [{ preset: 'ego-lite' }]);
  assert.deepEqual(await chosen(['start', '--browser', 'playwright-chromium'], { E2K_BROWSER: 'ego-lite' }), [{ preset: 'playwright-chromium' }]);
  assert.deepEqual(await chosen(['doctor', '--browser', 'ego-lite']), [{ preset: 'ego-lite' }]);
  assert.deepEqual(await chosen(['doctor'], { E2K_BROWSER_PATH: '/opt/x/browser' }), [{ path: '/opt/x/browser' }]);
});

test('no protocol method, MCP tool or open/step option can pick the browser', async () => {
  for (const opt of ['--browser', '--browser-path']) assert.equal(await main(['open', 'http://localhost:5173/', opt, 'x'], io()), 2, opt);
  const help = io(); await main(['help'], help);
  assert.match(help.outText(), /start \[--no-dialogs\] \[--headless\] \[--browser <预置>\] \[--browser-path <路径>\]/);
  assert.match(help.outText(), /会话里不能换/);
});

test('login without a terminal is refused (22)', async () => {
  const before = fake.calls.length;
  const t = io({ isTTY: false });
  assert.equal(await main(['login', 'http://localhost:5173/login.html'], t), 22);
  assert.match(t.errText(), /终端/);
  assert.equal(fake.calls.length, before);
});

test('login waits for Enter, then closes the login page', async () => {
  const before = fake.openPages().length;
  const t = io({ isTTY: true, stdinText: '\n' });
  assert.equal(await main(['login', 'http://localhost:5173/login.html'], t), 0);
  assert.equal(fake.openPages().length, before); assert.match(t.outText(), /按回车/);
});

// 在一个带 rules.json 的独立内核里跑 login：人按回车之前，页面发出 posts 条写（被只读规则拦下几条，收尾就报几条）。
async function loginWithBlockedWrites(posts: number): Promise<string> {
  const h = makeTmpHome();
  const f = new FakeDriver({ pages: pages() });
  writeFileSync(h.home.rulesFile, JSON.stringify({ version: 1, rules: [{ match: 'app.example.com', mode: 'readonly' }], loginHosts: ['sso.example.com'] }));
  const kernel = await startKernel({ focus: noFocus, home: h.home, driver: f, dialog: fakeDialog(approving) });
  try {
    // 规则文件是新的：先要人批准（login 收到 21 自己重试），再因为 app.example.com 已在规则里，不再问模式
    assert.equal(await main(['login', 'http://app.example.com/login'], io({ env: h.env, isTTY: true })), 0);
    const t = io({ env: h.env, isTTY: true });
    t.stdin.readLine = async () => {
      const pageId = f.openPages().at(-1)!;
      for (let i = 0; i < posts; i++) {
        const d = await f.emitRequest({ pageId, method: 'POST', url: 'http://app.example.com/api', topUrl: 'http://app.example.com/' });
        assert.equal(d.action, 'fulfill');
      }
      return '';
    };
    assert.equal(await main(['login', 'http://app.example.com/login'], t), 0);
    return t.outText();
  } finally { await kernel.stop(); h.cleanup(); }
}

test('open and login on changed rules: denied is exit 2, a kernel started without dialogs is exit 22, and neither opens a page', async () => {
  for (const [dialog, want] of [[fakeDialog(denying), 2], [noDialog, 22]] as const) {
    await withRules(GOOD_RULES, async (h) => {
      const f = new FakeDriver({ pages: pages() });
      const kk = await startKernel({ focus: noFocus, home: h.home, driver: f, dialog });
      try {
        // 弹不出框的内核第一次就是 22；有框的先 21，人拒绝之后再来才是 2
        if (want === 2) {
          assert.equal(await main(['open', 'http://localhost:5173/'], io({ env: h.env })), 21);
          await sleep(5);
        }
        const open = io({ env: h.env }); assert.equal(await main(['open', 'http://localhost:5173/'], open), want);
        const login = io({ env: h.env, isTTY: true }); assert.equal(await main(['login', 'http://localhost:5173/login.html'], login), want);
        assert.equal(f.openPages().length, 0);
        if (want === 2) assert.match(open.errText(), /人拒绝了这次规则改动/);
        else assert.match(open.errText(), /规则改了但弹不出批准框/);
      } finally { await kk.stop(); }
    });
  }
});

test('login prints the loginHosts hint when read-only rules blocked writes during the login, and nothing when none were blocked', async () => {
  const hinted = await loginWithBlockedWrites(2);
  assert.match(hinted, /登录过程中有 2 条写被只读规则拦下：身份提供方（SSO、SAML、OIDC）的主机可能没列进 rules\.json 的 loginHosts/);
  assert.match(hinted, /rules\.json 的 loginHosts；在不允许的域名上登录时，窗口里这个域名也按只读算/);   // deny 的登录窗口里写也是按只读拦的，文案不让人以为是别的规则
  assert.ok(!(await loginWithBlockedWrites(0)).includes('loginHosts'));
});

test('status and doctor', async () => {
  assert.equal(await main(['status'], io()), 0); assert.equal(await main(['doctor'], io()), 0);
  const t = io({ makeDriver: async () => new FakeDriver({ checks: [{ name: 'chromium-installed', ok: false, detail: '缺', fix: 'npx playwright install chromium' }] }) });
  assert.equal(await main(['doctor'], t), 22); assert.ok(t.outText().includes('npx playwright install chromium'));
});

type DocCheck = { name: string; ok: boolean; detail: string; fix?: string };
async function doctorChecks(e: NodeJS.ProcessEnv): Promise<{ code: number; checks: DocCheck[] }> {
  const t = io({ env: e }); const code = await main(['doctor', '--json'], t);
  return { code, checks: JSON.parse(t.outText()) as DocCheck[] };
}

test('doctor on a fresh home: profile-default is ok, creates nothing, and does not add its own exit 22', async () => {
  const h = makeTmpHome();
  try {
    rmSync(h.home.root, { recursive: true });
    const { checks } = await doctorChecks(h.env);
    const p = checks.find((c) => c.name === 'profile-default');
    assert.equal(p?.ok, true); assert.match(p?.detail ?? '', /从没用 login 登录过/);
    assert.ok(!existsSync(h.home.root));                              // doctor 不建任何东西
  } finally { h.cleanup(); }
});

test('doctor: a profile that only holds browser files still says nobody logged in with login; a record shows time and host', async () => {
  const h = makeTmpHome();
  try {
    mkdirSync(join(h.home.profilesDir, 'default'), { recursive: true, mode: 0o700 });
    writeFileSync(join(h.home.profilesDir, 'default', 'Local State'), '{}');
    let p = (await doctorChecks(h.env)).checks.find((c) => c.name === 'profile-default');
    assert.equal(p?.ok, true); assert.match(p?.detail ?? '', /用过；从没用 login 登录过（会话窗口里手动登录不会记在这里）/);
    writeFileSync(join(h.home.profilesDir, 'default.login.json'), JSON.stringify({ schema: 1, at: '2026-11-26T08:09:10.000Z', host: 'app.example.com' }));
    p = (await doctorChecks(h.env)).checks.find((c) => c.name === 'profile-default');
    assert.equal(p?.ok, true); assert.ok((p?.detail ?? '').includes('2026-11-26T08:09:10.000Z app.example.com'), p?.detail);
    assert.deepEqual(readdirSync(h.home.profilesDir).sort(), ['default', 'default.login.json']);
  } finally { h.cleanup(); }
});

test('doctor: one profile check per profile (default first), including slots, and a linked directory is not listed', async () => {
  const h = makeTmpHome();
  try {
    for (const n of ['admin', 'admin@t1']) mkdirSync(join(h.home.profilesDir, n), { recursive: true, mode: 0o700 });
    symlinkSync(h.home.root, join(h.home.profilesDir, 'linked'));
    writeFileSync(join(h.home.profilesDir, 'admin@t1' + '.login.json'), JSON.stringify({ schema: 1, at: '2026-11-26T08:09:10.000Z', host: 'app.example.com' }));
    const { checks } = await doctorChecks(h.env);
    assert.deepEqual(checks.filter((c) => c.name.startsWith('profile-')).map((c) => [c.name, c.ok]),
      [['profile-default', true], ['profile-admin', true], ['profile-admin@t1', true]]);
    const slot = checks.find((c) => c.name === 'profile-admin@t1');
    assert.match(slot?.detail ?? '', /^profiles\/admin@t1 没启动过；最近一次 login 2026-11-26T08:09:10.000Z app.example.com$/);
    assert.deepEqual(readdirSync(h.home.profilesDir).sort(), ['admin', 'admin@t1', 'admin@t1' + '.login.json', 'linked']);
  } finally { h.cleanup(); }
});

test('doctor: a profile directory others can enter fails only that profile\'s check', async () => {
  const h = makeTmpHome();
  try {
    mkdirSync(join(h.home.profilesDir, 'admin'), { recursive: true, mode: 0o755 }); chmodSync(join(h.home.profilesDir, 'admin'), 0o755);
    mkdirSync(join(h.home.profilesDir, 'other'), { mode: 0o700 });
    const { code, checks } = await doctorChecks(h.env);
    assert.deepEqual(checks.filter((c) => c.name.startsWith('profile-')).map((c) => [c.name, c.ok]),
      [['profile-default', true], ['profile-admin', false], ['profile-other', true]]);
    assert.equal(code, 22);
    assert.equal(statSync(join(h.home.profilesDir, 'admin')).mode & 0o777, 0o755);
  } finally { h.cleanup(); }
});

test('doctor: the host from the login record is redacted before it is printed', async () => {
  const h = makeTmpHome();
  try {
    mkdirSync(h.home.profilesDir, { recursive: true, mode: 0o700 });
    const label = 'Ab1'.repeat(14);
    writeFileSync(join(h.home.profilesDir, 'default.login.json'), JSON.stringify({ schema: 1, at: '2026-11-26T08:09:10.000Z', host: `${label}.example.com` }));
    const t = io({ env: h.env }); await main(['doctor'], t);
    assert.ok(!t.outText().includes(label)); assert.match(t.outText(), /\[REDACTED\]\.example\.com/);
  } finally { h.cleanup(); }
});

test('doctor: a profiles directory others can enter fails the profile check (the same state-directory rule as home), and nothing is changed', async () => {
  const h = makeTmpHome();
  try {
    mkdirSync(h.home.profilesDir, { mode: 0o755 }); chmodSync(h.home.profilesDir, 0o755);
    const { code, checks } = await doctorChecks(h.env);
    const p = checks.find((c) => c.name === 'profile-default');
    assert.equal(p?.ok, false); assert.equal(code, 22);
    assert.equal(statSync(h.home.profilesDir).mode & 0o777, 0o755);
  } finally { h.cleanup(); }
});

test('status prints a profile line; --json carries profiles[0].state and lastLogin', async () => {
  const j = io(); assert.equal(await main(['status', '--json'], j), 0);
  const r = JSON.parse(j.outText()) as { profiles: { name: string; state: string; lastLogin: unknown }[] };
  assert.equal(r.profiles[0]?.name, 'default'); assert.ok(['missing', 'never-launched', 'launched'].includes(r.profiles[0]?.state ?? ''));
  const t = io(); assert.equal(await main(['status'], t), 0);
  assert.match(t.outText(), /^profile default (?:目录还不存在|没启动过|用过)，最近一次 login (?:无|\S+ \S+)$/m);
});

const GOOD_RULES = JSON.stringify({ version: 1, rules: [{ match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'default' }], loginHosts: ['sso.example.com'] });

async function withRules(text: string | null, fn: (h: ReturnType<typeof makeTmpHome>) => Promise<void>): Promise<void> {
  const h = makeTmpHome();
  try {
    if (text !== null) writeFileSync(h.home.rulesFile, text);
    await fn(h);
  } finally { h.cleanup(); }
}

test('rule list without a rules file: says every host is default, exit 0, and creates nothing', async () => {
  await withRules(null, async (h) => {
    rmSync(h.home.root, { recursive: true });
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 0);
    assert.equal(t.outText(), '没有 rules.json，所有域名都是默认模式');
    assert.ok(!existsSync(h.home.root));
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 0);
    assert.deepEqual(JSON.parse(j.outText()), { path: h.home.rulesFile, rules: [], loginHosts: [], groups: [], hostModes: [], writes: [], hash: null, error: null, approved: true, pending: false, approvals: 'absent' });
  });
});

test('rule list shows groups with host lists and counts only, not endpoint paths or the identity probe', async () => {
  const withGroup = JSON.stringify({ version: 1, rules: [], loginHosts: ['sso.example.org'], groups: [{
    name: 'admin', hosts: ['admin.example.com'], loginHosts: ['sso.example.org'],
    readPosts: [{ method: 'POST', url: 'https://admin.example.com/v1/secret-path' }], logout: [{ url: 'https://admin.example.com/logout' }],
    identity: { selector: '#tenant', expect: 'Test Tenant' } }] });
  await withRules(withGroup, async (h) => {
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 0);
    assert.match(t.outText(), /^组 admin {2}hosts admin\.example\.com {2}loginHosts sso\.example\.org {2}readPosts 1 {2}persistedQueries 0 {2}logout 1 {2}identity 有 {2}（未批准）$/m);
    assert.ok(!t.outText().includes('secret-path') && !t.outText().includes('Test Tenant'));
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 0);
    const r = JSON.parse(j.outText()) as { groups: unknown[] };
    assert.deepEqual(r.groups, [{ name: 'admin', hosts: ['admin.example.com'], loginHosts: ['sso.example.org'], readPosts: 1, persistedQueries: 0, logout: 1, identity: true, approved: false }]);
    assert.ok(!j.outText().includes('secret-path') && !j.outText().includes('Test Tenant'));
    approveRulesFile(h.home);
    const t2 = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t2), 0);
    assert.match(t2.outText(), /identity 有 {2}（已批准）$/m);
    const j2 = io({ env: h.env }); await main(['rule', 'list', '--json'], j2);
    assert.deepEqual((JSON.parse(j2.outText()) as { groups: { approved: boolean }[] }).groups.map((g) => g.approved), [true]);
  });
});

test('rule list prints one line per rule with its approval, the login hosts and the hash; says when there are unapproved changes; does not need the kernel', async () => {
  await withRules(GOOD_RULES, async (h) => {
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 0);
    const out = t.outText();
    assert.match(out, /^\*\.example\.com {2}readonly {2}（未批准）$/m); assert.match(out, /^app\.example\.com {2}default {2}（未批准）$/m);
    assert.match(out, /^loginHosts {2}sso\.example\.com$/m); assert.match(out, /^hash {2}sha256:[0-9a-f]{16}$/m);
    assert.match(out, /^有未批准的改动（rule diff 查看）$/m);
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 0);
    const r = JSON.parse(j.outText()) as { path: string; rules: unknown[]; loginHosts: string[]; hash: string; error: null; approved: boolean; pending: boolean; approvals: string };
    assert.equal(r.path, h.home.rulesFile);
    assert.deepEqual(r.rules, [{ match: '*.example.com', mode: 'readonly', approved: false }, { match: 'app.example.com', mode: 'default', approved: false }]);
    assert.deepEqual(r.loginHosts, ['sso.example.com']); assert.match(r.hash, /^sha256:[0-9a-f]{16}$/); assert.equal(r.error, null);
    assert.deepEqual([r.approved, r.pending, r.approvals], [false, true, 'absent']);
    assert.ok(out.includes(r.hash));
    approveRulesFile(h.home);
    const t2 = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t2), 0);
    assert.match(t2.outText(), /^\*\.example\.com {2}readonly {2}（已批准）$/m); assert.ok(!t2.outText().includes('未批准') && !t2.outText().includes('rule diff'));
    const j2 = io({ env: h.env }); await main(['rule', 'list', '--json'], j2);
    const r2 = JSON.parse(j2.outText()) as { rules: { approved: boolean }[]; approved: boolean; pending: boolean; approvals: string };
    assert.deepEqual([r2.approved, r2.pending, r2.approvals, r2.rules.map((x) => x.approved)], [true, false, 'ok', [true, true]]);
    writeFileSync(h.home.rulesFile, GOOD_RULES.replace('"readonly"', '"default"'));   // 改一条：已批准的快照里没有它
    const t3 = io({ env: h.env }); await main(['rule', 'list'], t3);
    assert.match(t3.outText(), /^\*\.example\.com {2}default {2}（未批准）$/m); assert.match(t3.outText(), /^app\.example\.com {2}default {2}（已批准）$/m);
    assert.match(t3.outText(), /rule diff/);
  });
});

const DENY_RULES = JSON.stringify({ version: 1, rules: [{ match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'deny' }] });

test('rule list, rule diff and status show deny as 不允许 and --json keeps deny', async () => {
  await withRules(DENY_RULES, async (h) => {
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 0);
    assert.match(t.outText(), /^app\.example\.com {2}不允许 {2}（未批准）$/m); assert.ok(!t.outText().includes('deny'));
    assert.match(t.outText(), /^\*\.example\.com {2}readonly {2}（未批准）$/m);
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 0);
    assert.deepEqual((JSON.parse(j.outText()) as { rules: unknown[] }).rules, [{ match: '*.example.com', mode: 'readonly', approved: false }, { match: 'app.example.com', mode: 'deny', approved: false }]);
    approveRulesFile(h.home);
    const t2 = io({ env: h.env }); await main(['rule', 'list'], t2);
    assert.match(t2.outText(), /^app\.example\.com {2}不允许 {2}（已批准）$/m);
    // 把已批准的 deny 改成只读：放宽（排在前面），差异里是「不允许→只读」；--json 的行同样是中文文案
    writeFileSync(h.home.rulesFile, DENY_RULES.replace('"deny"', '"readonly"'));
    const d = io({ env: h.env }); assert.equal(await main(['rule', 'diff'], d), 0);
    assert.deepEqual(d.outText().split('\n').slice(1), ['~ 规则 app.example.com：不允许→只读']);
    // 改成 deny 的新条目：收紧
    writeFileSync(h.home.rulesFile, JSON.stringify({ version: 1, rules: [{ match: '*.example.com', mode: 'readonly' }, { match: 'app.example.com', mode: 'deny' }, { match: 'n.example.com', mode: 'deny' }] }));
    const d2 = io({ env: h.env }); await main(['rule', 'diff'], d2);
    assert.deepEqual(d2.outText().split('\n').slice(1), ['+ 规则 n.example.com（不允许）']);
    const dj = io({ env: h.env }); await main(['rule', 'diff', '--json'], dj);
    assert.deepEqual((JSON.parse(dj.outText()) as { lines: string[] }).lines, ['+ 规则 n.example.com（不允许）']);
    // status：生效的和待批的都按文案说；规则条数照常
    const kk = await startKernel({ focus: noFocus, home: h.home, driver: new FakeDriver({ pages: pages() }), dialog: fakeDialog(approving) });
    try {
      const st = io({ env: h.env }); assert.equal(await main(['status'], st), 0);
      assert.match(st.outText(), /^规则 2 条 sha256:/m);
      assert.match(st.outText(), /^规则文件有未批准的改动：.*不允许.*rule diff 查看/m);
      const sj = io({ env: h.env }); await main(['status', '--json'], sj);
      assert.equal((JSON.parse(sj.outText()) as { rules: { count: number } }).rules.count, 2);
    } finally { await kk.stop(); }
  });
});

test("doctor's rules check counts deny rules like any other", async () => {
  await withRules(DENY_RULES, async (h) => {
    const c = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(c?.ok, true); assert.equal(c?.detail, '2 条，有未批准的改动（node bin/e2k.js rule diff 查看）');
    approveRulesFile(h.home);
    const d = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(d?.ok, true); assert.equal(d?.detail, '2 条，已批准');
  });
});

test('rule list when the approvals file is unreadable: every rule is unapproved and it says so; a deleted rules.json with approved rules is a pending change', async () => {
  await withRules(GOOD_RULES, async (h) => {
    writeFileSync(h.home.approvalsFile, '{broken');
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 0);
    assert.match(t.outText(), /^批准记录读不了：内核不会启动，start 会把它改名留底再拒绝$/m); assert.match(t.outText(), /（未批准）/);
    const j = io({ env: h.env }); await main(['rule', 'list', '--json'], j);
    const r = JSON.parse(j.outText()) as { approved: boolean; approvals: string };
    assert.deepEqual([r.approved, r.approvals], [false, 'unreadable']);
  });
  await withRules(null, async (h) => {   // 没有 rules.json、批准记录读不了：顶层 approved 仍是 false
    writeFileSync(h.home.approvalsFile, '{broken');
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 0);
    const r = JSON.parse(j.outText()) as { approved: boolean; pending: boolean; approvals: string };
    assert.deepEqual([r.approved, r.pending, r.approvals], [false, false, 'unreadable']);
    const t = io({ env: h.env }); await main(['rule', 'list'], t);
    assert.match(t.outText(), /^批准记录读不了：内核不会启动，start 会把它改名留底再拒绝$/m);
  });
  await withRules(GOOD_RULES, async (h) => {
    approveRulesFile(h.home);
    rmSync(h.home.rulesFile);
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 0);
    assert.match(t.outText(), /^没有 rules\.json，但批准记录里还有规则/m); assert.match(t.outText(), /^有未批准的改动（rule diff 查看）$/m);
    const j = io({ env: h.env }); await main(['rule', 'list', '--json'], j);
    assert.deepEqual([(JSON.parse(j.outText()) as { approved: boolean }).approved], [false]);
  });
});

test('rule diff prints the pending file hash first, then the whole difference, relaxing lines before tightening ones', async () => {
  const base = { version: 1, rules: [{ match: 'app.example.com', mode: 'default' }] };
  await withRules(JSON.stringify(base), async (h) => {
    approveRulesFile(h.home);
    const none = io({ env: h.env }); assert.equal(await main(['rule', 'diff'], none), 0); assert.equal(none.outText(), '没有未批准的改动');
    const next = { version: 1, rules: [{ match: 'app.example.com', mode: 'readonly' }, { match: 'new.example.com', mode: 'default' }],
      loginHosts: ['sso.example.org'] };
    writeFileSync(h.home.rulesFile, JSON.stringify(next));
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'diff'], t), 0);
    const lines = t.outText().split('\n');
    assert.match(lines[0]!, /^待批文件 sha256:[0-9a-f]{12}$/);
    assert.deepEqual(lines.slice(1), ['+ 顶层登录主机：sso.example.org', '+ 规则 new.example.com（默认）', '~ 规则 app.example.com：默认→只读']);
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'diff', '--json'], j), 0);
    const r = JSON.parse(j.outText()) as { path: string; approvals: string; pending: boolean; hash: string; lines: string[]; error: null };
    assert.deepEqual([r.path, r.approvals, r.pending, r.error], [h.home.rulesFile, 'ok', true, null]);
    assert.ok(`待批文件 ${r.hash.slice(0, 19)}` === lines[0]); assert.equal(r.lines.length, 3);
  });
});

test('rule diff is not truncated at 12 lines; a deleted rules.json, a bad file and unreadable approvals each have their own output', async () => {
  const many = { version: 1, rules: Array.from({ length: 15 }, (_, i) => ({ match: `h${i}.example.com`, mode: 'readonly' })) };
  await withRules(JSON.stringify(many), async (h) => {
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'diff'], t), 0);
    assert.equal(t.outText().split('\n').length, 1 + 15);
    approveRulesFile(h.home);
    rmSync(h.home.rulesFile);
    const d = io({ env: h.env }); assert.equal(await main(['rule', 'diff'], d), 0);
    assert.deepEqual(d.outText().split('\n'), ['待批文件 无（文件被删了）', '规则文件被删了：所有规则失效']);
    writeFileSync(h.home.rulesFile, '{"version":1,"rules":null}');
    const b = io({ env: h.env }); assert.equal(await main(['rule', 'diff'], b), 2);
    assert.match(b.outText(), /规则文件格式有误：rules must be an array/);
    const bj = io({ env: h.env }); assert.equal(await main(['rule', 'diff', '--json'], bj), 2);
    assert.match((JSON.parse(bj.outText()) as { error: string }).error, /rules must be an array/);
    writeFileSync(h.home.rulesFile, JSON.stringify(many)); writeFileSync(h.home.approvalsFile, 'garbage');
    const u = io({ env: h.env }); assert.equal(await main(['rule', 'diff'], u), 0);
    assert.match(u.outText(), /^批准记录读不了：内核不会启动，start 会把它改名留底再拒绝$/m); assert.equal(u.outText().split('\n').length, 1 + 1 + 15);
  });
});

test('rule diff reads the files itself and writes nothing: no approvals.json appears, and it takes no extra arguments', async () => {
  await withRules(GOOD_RULES, async (h) => {
    assert.equal(await main(['rule', 'diff'], io({ env: h.env })), 0);
    assert.ok(!existsSync(h.home.approvalsFile));
    assert.equal(await main(['rule', 'diff', 'x'], io({ env: h.env })), 2);
    assert.equal(await main(['rule', 'approve'], io({ env: h.env })), 2);
  });
});

test('rule list on a bad file: prints the parse error and exits 2; --json carries it in error', async () => {
  await withRules('{"version":1,"rules":null}', async (h) => {
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 2);
    assert.match(t.outText(), /规则文件格式有误：rules must be an array/);
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 2);
    const r = JSON.parse(j.outText()) as { rules: unknown[]; hash: unknown; error: string };
    assert.match(r.error, /rules must be an array/); assert.deepEqual(r.rules, []); assert.equal(r.hash, null);
  });
  await withRules('not json', async (h) => { assert.equal(await main(['rule', 'list'], io({ env: h.env })), 2); });
});

test('rule: needs the list or diff subcommand and takes no extra arguments; help lists them', async () => {
  assert.equal(await main(['rule'], io()), 2);
  assert.equal(await main(['rule', 'add'], io()), 2);
  assert.equal(await main(['rule', 'list', 'x'], io()), 2);
  const h = io(); assert.equal(await main(['help'], h), 0); assert.match(h.outText(), /rule list \[--json\]/); assert.match(h.outText(), /rule diff \[--json\]/);
});

test('a token-shaped key in a bad rules file is redacted in rule list (text and --json) and in doctor', async () => {
  const label = 'Ab1'.repeat(13);   // 39 个字符：未知键名会被 usage 报错带出来，且长得像 token
  await withRules(JSON.stringify({ version: 1, rules: [], [label]: 1 }), async (h) => {
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 2);
    assert.ok(!t.outText().includes(label)); assert.match(t.outText(), /unexpected key/);
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 2);
    assert.ok(!j.outText().includes(label)); assert.match((JSON.parse(j.outText()) as { error: string }).error, /unexpected key/);
    const d = io({ env: h.env }); await main(['doctor'], d);
    assert.ok(!d.outText().includes(label)); assert.match(d.outText(), /unexpected key/);
    const dj = await doctorChecks(h.env);
    assert.ok(!JSON.stringify(dj.checks).includes(label));
  });
});

test('status text prints one line per profile, slots included; "running" means any instance is up', () => {
  const st = { version: '0.1.0', pid: 1, home: '/x', driver: { name: 'fake', capabilities: { networkInterception: true, crossProcessIframes: 'yes', nativeFormSubmit: 'yes', selectorDialect: 'playwright' } },
    instance: 'running', sessions: [], profiles: [{ name: 'default', state: 'missing', lastLogin: null },
      { name: 'admin@t1', state: 'launched', lastLogin: { at: '2026-11-26T08:09:10.000Z', host: 'app.example.com' } }] } as unknown as StatusResult;
  const out = formatStatus(st);
  assert.match(out, /^浏览器 在运行$/m);
  assert.match(out, /^profile default 目录还不存在，最近一次 login 无$/m);
  assert.match(out, /^profile admin@t1 用过，最近一次 login 2026-11-26T08:09:10\.000Z app\.example\.com$/m);
});

function statusWith(provider: string | undefined, profiles: unknown[]): StatusResult {
  return { version: '0.1.0', pid: 1, home: '/x', driver: { name: 'fake', ...(provider === undefined ? {} : { browser: { provider, label: 'x', honorsNoStartupWindow: true } }),
    capabilities: { networkInterception: true, crossProcessIframes: 'yes', nativeFormSubmit: 'yes', selectorDialect: 'playwright' } },
    instance: 'stopped', sessions: [], profiles } as unknown as StatusResult;
}

test('status text: a profile line says which browser it is bound to, and when the kernel runs another one', () => {
  const same = formatStatus(statusWith('playwright-chromium', [{ name: 'g', state: 'launched', lastLogin: null, bound: 'playwright-chromium' }]));
  assert.match(same, /^profile g 用过，最近一次 login 无，绑定 playwright-chromium$/m);
  const other = formatStatus(statusWith('ego-lite', [{ name: 'g', state: 'launched', lastLogin: null, bound: 'playwright-chromium' }]));
  assert.match(other, /^profile g 用过，最近一次 login 无，绑定 playwright-chromium，当前内核是 ego-lite$/m);
  const none = formatStatus(statusWith('ego-lite', [{ name: 'g', state: 'launched', lastLogin: null, bound: null }]));
  assert.match(none, /^profile g 用过，最近一次 login 无$/m);
  const unknownKernel = formatStatus(statusWith(undefined, [{ name: 'g', state: 'launched', lastLogin: null, bound: 'ego-lite' }]));
  assert.match(unknownKernel, /^profile g 用过，最近一次 login 无，绑定 ego-lite$/m);
  const old = formatStatus(statusWith('ego-lite', [{ name: 'g', state: 'launched', lastLogin: null }]));   // 旧内核没有 bound 字段
  assert.match(old, /^profile g 用过，最近一次 login 无$/m);
});

test('status from an older kernel (no rules field) still formats', () => {
  const old = { version: '0.1.0', pid: 1, home: '/x', driver: { name: 'fake', capabilities: { networkInterception: true, crossProcessIframes: 'yes', nativeFormSubmit: 'yes', selectorDialect: 'playwright' } },
    instance: 'stopped', sessions: [], profiles: [] } as unknown as StatusResult;
  assert.doesNotThrow(() => formatStatus(old));
  assert.ok(!formatStatus(old).includes('规则'));
});

test('status carries rules (the approved ones); the text format adds a line for a broken file, for unapproved changes and when approvals.json was changed from outside', async () => {
  await withRules(GOOD_RULES, async (h) => {
    const kk = await startKernel({ focus: noFocus, home: h.home, driver: new FakeDriver({ pages: pages() }), dialog: fakeDialog(approving) });
    try {
      assert.equal(await main(['open', 'http://localhost:5173/'], io({ env: h.env })), 21);   // 批准走弹框：第一次 open 得 21，人点批准后重试
      const opened = io({ env: h.env }); assert.equal(await main(['open', 'http://localhost:5173/', '--json'], opened), 0);
      assert.equal((await call(h.home, 'close', { session: (JSON.parse(opened.outText()) as { session: string }).session })).ok, true);
      const j = io({ env: h.env }); assert.equal(await main(['status', '--json'], j), 0);
      const r = JSON.parse(j.outText()) as { rules: { count: number; hash: string; error: unknown; pending: unknown; approvals: string; approvalsChanged: boolean } };
      assert.equal(r.rules.count, 2); assert.match(r.rules.hash, /^sha256:[0-9a-f]{16}$/); assert.equal(r.rules.error, null);
      assert.deepEqual([r.rules.pending, r.rules.approvals, r.rules.approvalsChanged], [null, 'ok', false]);
      const t = io({ env: h.env }); await main(['status'], t);
      assert.match(t.outText(), /^规则 2 条 sha256:[0-9a-f]{16}$/m); assert.ok(!t.outText().includes('规则文件有错') && !t.outText().includes('未批准'));
      writeFileSync(h.home.rulesFile, GOOD_RULES.replace('"readonly"', '"default"'));   // status 之前会先重读文件
      const pend = io({ env: h.env }); assert.equal(await main(['status'], pend), 0);
      assert.match(pend.outText(), /^规则文件有未批准的改动：.*只有新增或改严（只读、不允许）的规则条目已先生效.*rule diff 查看/m); assert.match(pend.outText(), /^规则 2 条 sha256:/m);
      const pj = io({ env: h.env }); await main(['status', '--json'], pj);
      const pr = JSON.parse(pj.outText()) as { rules: { count: number; hash: string; pending: { hash: string; tooLong: boolean } } };
      assert.equal(pr.rules.count, 2); assert.equal(pr.rules.hash, r.rules.hash); assert.match(pr.rules.pending.hash, /^sha256:[0-9a-f]{16}$/); assert.equal(pr.rules.pending.tooLong, false);
      writeFileSync(h.home.rulesFile, '{"version":1,"rules":null}');
      const bad = io({ env: h.env }); assert.equal(await main(['status'], bad), 0);
      assert.match(bad.outText(), /^规则文件有错，open 会被拒绝：规则文件格式有误：rules must be an array$/m);
      const bj = io({ env: h.env }); await main(['status', '--json'], bj);
      const br = JSON.parse(bj.outText()) as { rules: { count: number; hash: string; error: string; pending: unknown } };
      assert.equal(br.rules.count, 2); assert.match(br.rules.error, /rules must be an array/); assert.equal(br.rules.pending, null);   // 仍用批准的那份，坏文件不进待批
      writeFileSync(h.home.rulesFile, GOOD_RULES);
      rmSync(h.home.approvalsFile);                                                  // 运行中被删：内存里的批准不降级，只报提示
      const gone = io({ env: h.env }); await main(['status'], gone);
      assert.match(gone.outText(), /^批准记录文件被外部改过/m); assert.match(gone.outText(), /^规则 2 条 sha256:/m);
      const gj = io({ env: h.env }); await main(['status', '--json'], gj);
      const gr = JSON.parse(gj.outText()) as { rules: { count: number; approvalsChanged: boolean; pending: unknown } };
      assert.deepEqual([gr.rules.count, gr.rules.approvalsChanged, gr.rules.pending], [2, true, null]);
    } finally { await kk.stop(); }
  });
});

test('status without a rules file says there are none', async () => {
  const t = io(); assert.equal(await main(['status'], t), 0);
  assert.match(t.outText(), /^规则 0 条$/m);
});

test('doctor reports the domain rules even when the kernel is not running: none, unapproved changes, approved, unreadable approvals', async () => {
  await withRules(null, async (h) => {
    const { code, checks } = await doctorChecks(h.env);
    const c = checks.find((x) => x.name === 'rules');
    assert.equal(c?.ok, true); assert.match(c?.detail ?? '', /没有规则/); assert.equal(code, 22);   // 22 只来自内核没在跑
  });
  await withRules(GOOD_RULES, async (h) => {
    const c = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(c?.ok, true); assert.equal(c?.detail, '2 条，有未批准的改动（node bin/e2k.js rule diff 查看）');
    approveRulesFile(h.home);
    const d = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(d?.ok, true); assert.equal(d?.detail, '2 条，已批准');
    writeFileSync(h.home.rulesFile, GOOD_RULES.replace('"readonly"', '"default"'));
    assert.equal((await doctorChecks(h.env)).checks.find((x) => x.name === 'rules')?.detail, '2 条，有未批准的改动（node bin/e2k.js rule diff 查看）');
    writeFileSync(h.home.approvalsFile, '{broken');
    const { code, checks } = await doctorChecks(h.env);
    const u = checks.find((x) => x.name === 'rules');
    assert.equal(u?.ok, false); assert.equal(u?.detail, '批准记录读不了：内核不会启动，start 会把它改名留底再拒绝'); assert.match(u?.fix ?? '', /approvals\.json/); assert.equal(code, 22);
  });
});

const LOGGED_IN_FIX = '批准记录不存在，但有 profile 登录过：登录时选的模式（只读、不允许）已经丢失。放回能读的 approvals.json，或确认后删掉 profiles/ 下的 *.login.json 再启动，之后对要只读或不允许的主机重新 login 选模式';

test('doctor: no approvals record plus a profile that was logged in, or plus a kept-aside file, fails the rules check with the start-refusal sentence as the fix; a fresh home and a readable record do not', async () => {
  await withRules(null, async (h) => {
    const none = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(none?.ok, true); assert.equal(none?.fix, undefined); assert.match(none?.detail ?? '', /没有规则/);
    recordLogin(h.home, 'default', new Date(), 'app.example.com');
    const { code, checks } = await doctorChecks(h.env);
    const lost = checks.find((x) => x.name === 'rules');
    assert.equal(lost?.ok, false); assert.equal(lost?.detail, '批准记录不存在，但有 profile 登录过：内核不会启动'); assert.equal(lost?.fix, LOGGED_IN_FIX);
    assert.equal(code, 22);
    rmSync(join(h.home.profilesDir, 'default.login.json'));
    writeFileSync(join(h.home.profilesDir, 'default.login.json'), '{');   // 读不出的 login.json 也算
    const corrupt = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(corrupt?.ok, false); assert.equal(corrupt?.fix, LOGGED_IN_FIX);
    rmSync(join(h.home.profilesDir, 'default.login.json'));
    recordLogin(h.home, 'work', new Date(), 'app.example.com');            // profiles/work/ 不存在
    const noDir = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(noDir?.ok, false); assert.equal(noDir?.fix, LOGGED_IN_FIX);
    rmSync(join(h.home.profilesDir, 'work.login.json'));
    recordLogin(h.home, 'default', new Date(), 'app.example.com');
    writeFileSync(join(h.home.root, 'approvals.json.unreadable-20261202103045'), '{');
    const aside = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(aside?.ok, false); assert.equal(aside?.detail, '批准记录不存在，但有留底的批准记录：内核不会启动');
    assert.equal(aside?.fix, '有留底的批准记录 approvals.json.unreadable-20261202103045：放回能读的版本并改名为 approvals.json，或确认后删掉它和 profiles/ 下的 *.login.json 再启动（登录时选的只读、不允许模式会丢失，之后要重新 login 选）');
    rmSync(join(h.home.root, 'approvals.json.unreadable-20261202103045'));
    ApprovalStore.open(h.home.approvalsFile, () => {}).update((r) => { r.hostModes['app.example.com'] = 'default'; return r; });   // 放回了能读的记录
    const back = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(back?.ok, true); assert.equal(back?.fix, undefined);
  });
  await withRules(null, async (h) => {
    const kept = join(h.home.root, 'approvals.json.unreadable-20261202103045');
    writeFileSync(kept, '{');
    const only = (await doctorChecks(h.env)).checks.find((x) => x.name === 'rules');
    assert.equal(only?.ok, false, 'a kept-aside file alone is enough');
  });
});

test('open --record: the second of two identical requests after one click is busy, and the CLI exits 2 with the fixed message', async () => {
  await withRules(null, async (h) => {
    const fake = new FakeDriver({ pages: pages() });
    const kk = await startKernel({ focus: noFocus, home: h.home, driver: fake, dialog: fakeDialog((r) => ({ kind: 'button', button: r.buttons.includes('只录视频') ? '只录视频' : '拒绝' })) });
    try {
      assert.equal(await main(['open', 'http://localhost:5173/', '--record'], io({ env: h.env })), 21);
      await sleep(10);
      // 批准的答复只在「占实例」之前被认领着：占到实例就用掉了，再来的 open 要重新问（21）。所以要让输家碰上「被认领」，
      // 赢家必须一直停在启动实例这一步，直到输家已经退出；不能靠时间碰巧重叠。
      let openGate = (): void => {};
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      const launch = fake.launch.bind(fake);
      fake.launch = async (...args: Parameters<typeof launch>) => { await gate; return launch(...args); };
      const a = io({ env: h.env }); const b = io({ env: h.env });
      const runs = [main(['open', 'http://localhost:5173/', '--record'], a), main(['open', 'http://localhost:5173/', '--record'], b)]
        .map((run, i) => run.then((code) => ({ i, code })));
      const first = await Promise.race(runs);   // 赢家被拦在启动上，先退出的只会是输家
      assert.equal(first.code, 2);
      openGate();
      const second = await runs[1 - first.i]!;
      assert.equal(second.code, 0);
      assert.match((first.i === 0 ? a : b).errText(), /同一个录制批准正在被另一个 open 使用/);
    } finally { await kk.stop(); }
  });
});

test('doctor fails the rules check on a bad file, with a fix that points at rule list', async () => {
  await withRules('{"version":1,"rules":null}', async (h) => {
    const { code, checks } = await doctorChecks(h.env);
    const c = checks.find((x) => x.name === 'rules');
    assert.equal(c?.ok, false); assert.match(c?.detail ?? '', /rules must be an array/);
    assert.equal(c?.fix, '改好 $E2K_HOME/rules.json，或运行 node bin/e2k.js rule list 看错误'); assert.equal(code, 22);
  });
});

const NO_DIALOG_HINT = '弹不出批准框，需要批准的操作会返回 22';

async function approvalDialogCheck(managerName: () => Promise<string | null>): Promise<{ code: number; check: DocCheck | undefined; all: DocCheck[] }> {
  const t = io({ managerName }); const code = await main(['doctor', '--json'], t);
  const all = JSON.parse(t.outText()) as DocCheck[];
  return { code, check: all.find((c) => c.name === 'approval-dialog'), all };
}

test('doctor: the approval dialog check is ok on an Aqua session and has no fix', async () => {
  const { code, check } = await approvalDialogCheck(async () => 'Aqua');
  assert.equal(check?.ok, true); assert.equal(check?.fix, undefined); assert.ok(!(check?.detail ?? '').includes('22')); assert.equal(code, 0);
});

test('doctor: a non-Aqua session (Background) says approvals cannot pop up, and still does not fail the exit code', async () => {
  const { code, check } = await approvalDialogCheck(async () => 'Background');
  assert.ok((check?.detail ?? '').includes(NO_DIALOG_HINT), check?.detail);
  assert.equal(code, 0);                                              // 其余检查都过：这一项不让 doctor 变成 22
});

test('doctor: when managername cannot be read (null or throws) it gives the same hint as a non-Aqua session', async () => {
  for (const f of [async () => null, async (): Promise<string | null> => { throw new Error('boom'); }]) {
    const { code, check } = await approvalDialogCheck(f);
    assert.ok((check?.detail ?? '').includes(NO_DIALOG_HINT), check?.detail);
    assert.equal(code, 0);
  }
});

test('doctor: the approval dialog check never calls osascript', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2k-fake-osa-'));
  const marker = join(dir, 'called');
  writeFileSync(join(dir, 'osascript'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  const oldPath = process.env['PATH'];
  process.env['PATH'] = `${dir}:${oldPath ?? ''}`;
  try {
    for (const name of ['Aqua', 'Background']) await approvalDialogCheck(async () => name);
    assert.ok(!existsSync(marker), 'doctor 调了 osascript');
  } finally {
    if (oldPath === undefined) delete process.env['PATH']; else process.env['PATH'] = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor without a kernel says how to start one', async () => {
  const t = io({ env: emptyEnv });
  assert.equal(await main(['doctor', '--json'], t), 22);
  const checks = JSON.parse(t.outText()) as { name: string; ok: boolean; fix?: string }[];
  const running = checks.find((c) => c.name === 'kernel-running');
  assert.equal(running?.ok, false); assert.equal(running?.fix, 'node bin/e2k.js start');
  assert.equal(checks.find((c) => c.name === 'kernel-version')?.ok, true);
  assert.deepEqual(checks.map((c) => c.name),
    ['node-version', 'platform', 'home-permissions', 'socket-path-length', 'profile-default', 'rules', 'approval-dialog', 'fake', 'kernel-running', 'kernel-version']);
});

// ---- 构建信息和版本偏差（A1，R17）----

test('status --json carries build: features is PROTOCOL_FEATURES, startedAt an ISO time, commit and builtAt what readBuildInfo reads', async () => {
  const j = io(); assert.equal(await main(['status', '--json'], j), 0);
  const r = JSON.parse(j.outText()) as { build: { commit: string | null; builtAt: string | null; startedAt: string; features: number } };
  assert.equal(r.build.features, PROTOCOL_FEATURES);
  assert.match(r.build.startedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(Date.now() - Date.parse(r.build.startedAt) < 10 * 60_000 && Date.parse(r.build.startedAt) <= Date.now());
  assert.deepEqual([r.build.commit, r.build.builtAt], [readBuildInfo(repoRootDir()).commit, readBuildInfo(repoRootDir()).builtAt]);
  if (r.build.commit !== null) assert.match(r.build.commit, /^[0-9a-f]{12}$/, 'redaction leaves the commit alone');
});

test('status text prints the kernel line: commit, build time, start time, browser provider', () => {
  const st = { version: '0.1.0', pid: 1, home: '/x', build: { commit: 'abcdef012345', builtAt: '2026-12-01T00:00:00.000Z', startedAt: '2026-12-02T01:02:03.000Z', features: PROTOCOL_FEATURES },
    driver: { name: 'fake', browser: { provider: 'ego-lite', label: 'x', honorsNoStartupWindow: true }, capabilities: { networkInterception: true, crossProcessIframes: 'yes', nativeFormSubmit: 'yes', selectorDialect: 'playwright' } },
    instance: 'stopped', sessions: [], profiles: [] } as unknown as StatusResult;
  assert.match(formatStatus(st), /^内核 abcdef012345 构建于 2026-12-01T00:00:00\.000Z 启动于 2026-12-02T01:02:03\.000Z，浏览器 ego-lite$/m);
  const none = { ...st, build: { ...st.build, commit: null, builtAt: null }, driver: { ...st.driver, browser: undefined } } as unknown as StatusResult;
  assert.match(formatStatus(none), /^内核 未知 构建于 未知 启动于 2026-12-02T01:02:03\.000Z，浏览器 未知$/m);
});

test('status text: a kernel that returns a malformed build prints no kernel line instead of throwing', () => {
  const base = { version: '0.1.0', pid: 1, home: '/x', driver: { name: 'fake', capabilities: { networkInterception: true, crossProcessIframes: 'yes', nativeFormSubmit: 'yes', selectorDialect: 'playwright' } },
    instance: 'stopped', sessions: [], profiles: [] };
  for (const build of [null, 'x', 42, [], true]) {
    const out = (): string => formatStatus({ ...base, build } as unknown as StatusResult);
    assert.doesNotThrow(out, JSON.stringify(build));
    assert.ok(!out().includes('内核 '), JSON.stringify(build));
  }
  assert.match(formatStatus({ ...base, build: { commit: 5, builtAt: null, startedAt: 7 } } as unknown as StatusResult), /^内核 未知 构建于 未知 启动于 未知，浏览器 未知$/m);
});

test('status text lists each pending dialog: id, title, kind, queued or showing with the time left, and an older kernel without the field still formats', () => {
  const st = { version: '0.1.0', pid: 1, home: '/x', driver: { name: 'fake', capabilities: { networkInterception: true, crossProcessIframes: 'yes', nativeFormSubmit: 'yes', selectorDialect: 'playwright' } },
    instance: 'stopped', sessions: [], profiles: [], pendingApprovals: [
      { id: 'a-1b2c3d', kind: 'rules', title: 'e2k：域名规则改了', state: 'showing', ageSec: 12, expiresInSec: 108 },
      { id: 'a-4e5f60', kind: 'deny-open', title: 'e2k：打开不允许的域名', state: 'queued', ageSec: 3, expiresInSec: null }, 'junk', null, { id: 5 }] } as unknown as StatusResult;
  const out = formatStatus(st);
  assert.match(out, /^待批弹框 a-1b2c3d「e2k：域名规则改了」（rules）正在弹出，还剩 108 秒，已等 12 秒$/m);
  assert.match(out, /^待批弹框 a-4e5f60「e2k：打开不允许的域名」（deny-open）在排队，已等 3 秒$/m);
  assert.equal(out.split('\n').filter((l) => l.startsWith('待批弹框')).length, 2);
  assert.ok(!formatStatus({ ...st, pendingApprovals: [] } as unknown as StatusResult).includes('待批弹框'));
  assert.doesNotThrow(() => formatStatus({ ...st, pendingApprovals: undefined } as unknown as StatusResult));
});

const KERNEL_OLDER = '内核比这个 CLI 旧：请人重启内核（status 里看它的启动时间和提交）';
const unexpectedKey = (message: string): Response => ({ v: 1, id: 'x', ok: false, error: { code: 'usage', message } });
const rejected = async (r: Response): Promise<E2kError> => {
  const home = makeTmpHome();
  try {
    await makeSend(home.home, 'e2k', async () => r)('step', {});
  } catch (e) { return e as E2kError; } finally { home.cleanup(); }
  throw new Error('makeSend did not throw');
};

test('makeSend: the kernel saying "unexpected key" after local validation means an older kernel; next says to restart it', async () => {
  const e = await rejected(unexpectedKey('params has an unexpected key "x"'));
  assert.equal(e.code, 'usage'); assert.equal(e.message, 'params has an unexpected key "x"'); assert.equal(e.next, KERNEL_OLDER);
  const nested = await rejected(unexpectedKey('params.ops[0] has an unexpected key "waitUntil"'));
  assert.equal(nested.next, KERNEL_OLDER);
  // open --no-snapshot 打到旧内核；新内核报全的多错误消息里夹着 unexpected key 也一样。
  assert.equal((await rejected(unexpectedKey('params has an unexpected key "noSnapshot"'))).next, KERNEL_OLDER);
  assert.equal((await rejected(unexpectedKey('params.ops[0].target must be a string；params.ops[2] has an unexpected key "limit"'))).next, KERNEL_OLDER);
});

test('makeSend: other usage messages, other codes and a kernel-given next are left alone', async () => {
  const other = await rejected(unexpectedKey('params.url must be a string'));
  assert.equal(other.code, 'usage'); assert.equal(other.next, undefined);
  const withNext = await rejected({ v: 1, id: 'x', ok: false, error: { code: 'busy', message: 'params has an unexpected key "x"', next: 'later' } });
  assert.equal(withNext.code, 'busy'); assert.equal(withNext.next, 'later');
  const usageNext = await rejected({ v: 1, id: 'x', ok: false, error: { code: 'usage', message: 'params.url must be a string', next: 'fix it' } });
  assert.equal(usageNext.next, 'fix it');
});

// 假内核：在 home 的 socket 上对每个请求回 reply 给的回应（只回话，不做别的）。
function stubKernel(home: Home, reply: (method: string) => unknown): Promise<{ close(): Promise<void> }> {
  const server = createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
      sock.end(`${JSON.stringify({ v: 1, id: req.id, ...(reply(req.method) as object) })}\n`);
    });
    sock.on('error', () => undefined);
  });
  return new Promise((resolve) => {
    server.listen(home.socket, () => { resolve({ close: () => new Promise<void>((done) => { server.close(() => { done(); }); }) }); });
  });
}

test('a real CLI command against a kernel that rejects a key: exit 2 with the older-kernel hint', async () => {
  const h = makeTmpHome();
  const k = await stubKernel(h.home, () => ({ ok: false, error: { code: 'usage', message: 'params has an unexpected key "url"' } }));
  try {
    const t = io({ env: h.env });
    assert.equal(await main(['open', 'http://localhost:5173/'], t), 2);
    assert.ok(t.errText().includes(KERNEL_OLDER), t.errText());
  } finally { await k.close(); h.cleanup(); }
});

type KernelBuild = { commit: string | null; builtAt: string | null; startedAt: string; features: number };
async function kernelVersionCheck(version: string, build: KernelBuild | undefined): Promise<DocCheck> {
  const h = makeTmpHome();
  const k = await stubKernel(h.home, () => ({ ok: true, result: { version, pid: 1, ...(build === undefined ? {} : { build }) } }));
  try {
    const checks = await runDoctor(h.home, new FakeDriver({ pages: pages() }), 'e2k', async () => 'Aqua');
    return checks.find((c) => c.name === 'kernel-version') as DocCheck;
  } finally { await k.close(); h.cleanup(); }
}
const myCommit = readBuildInfo(repoRootDir()).commit;
const build = (o: Partial<KernelBuild> = {}): KernelBuild => ({ commit: myCommit, builtAt: null, startedAt: '2026-12-02T00:00:00.000Z', features: PROTOCOL_FEATURES, ...o });

test('doctor kernel-version: a kernel with fewer protocol features than the CLI fails and says to restart it', async () => {
  const c = await kernelVersionCheck('0.1.0', build({ features: PROTOCOL_FEATURES - 1 }));
  assert.equal(c.ok, false); assert.match(c.detail, /内核比这个 CLI 旧/); assert.equal(c.fix, '停掉内核后重新运行 e2k start');
});

test('doctor kernel-version: a kernel with more features than the CLI fails too (the CLI is the old one)', async () => {
  const c = await kernelVersionCheck('0.1.0', build({ features: PROTOCOL_FEATURES + 1 }));
  assert.equal(c.ok, false); assert.match(c.detail, /内核比这个 CLI 新/); assert.ok(c.fix !== undefined && !c.fix.includes('start'));
});

test('doctor kernel-version: a different commit fails; an unknown commit on either side does not', async (t) => {
  const other = myCommit === '0123456789ab' ? 'ba9876543210' : '0123456789ab';
  if (myCommit !== null) {
    const c = await kernelVersionCheck('0.1.0', build({ commit: other }));
    assert.equal(c.ok, false); assert.ok(c.detail.includes(other) && c.detail.includes(myCommit)); assert.equal(c.fix, '停掉内核后重新运行 e2k start');
  } else t.diagnostic('no .git here: the CLI side of the commit comparison is not exercised');
  assert.equal((await kernelVersionCheck('0.1.0', build({ commit: null }))).ok, true);
});

test('doctor kernel-version: a malformed build from the kernel is treated as no build (version only) and never throws', async () => {
  const bad: unknown[] = [null, 'x', 7, [], {}, { features: '2' }, { features: null }, { features: 1.5 }, { features: PROTOCOL_FEATURES - 1, commit: 'zzz' },
    { features: PROTOCOL_FEATURES - 1, commit: 12 }, { features: PROTOCOL_FEATURES - 1, commit: 'ABCDEF012345' }, { features: PROTOCOL_FEATURES - 1, commit: 'abcdef01234' }];
  for (const b of bad) {
    const c = await kernelVersionCheck('0.1.0', b as KernelBuild);
    assert.equal(c.ok, true, JSON.stringify(b)); assert.equal(c.detail, '0.1.0', JSON.stringify(b));
  }
  assert.equal((await kernelVersionCheck('0.0.9', null as unknown as KernelBuild)).ok, false, 'the version still decides');
});

test('doctor kernel-version: an old kernel without build (same version) is ok; a different version still fails', async () => {
  const c = await kernelVersionCheck('0.1.0', undefined);
  assert.equal(c.ok, true); assert.equal(c.detail, '0.1.0');
  const d = await kernelVersionCheck('0.0.9', undefined);
  assert.equal(d.ok, false); assert.equal(d.detail, '内核 0.0.9，CLI 0.1.0');
  assert.equal((await kernelVersionCheck('0.1.0', build())).ok, true);
});

// ---- 浏览器绑定不一致只是提醒（A5）----

function boundHome(provider: string): ReturnType<typeof makeTmpHome> {
  const h = makeTmpHome();
  prepareProfileDir(h.home, 'g');
  recordBrowserBinding(h.home, 'g', provider);
  return h;
}
const profileCheck = (checks: DocCheck[], name: string): DocCheck => checks.find((c) => c.name === `profile-${name}`) as DocCheck;
const withBrowser = (provider: string): FakeDriver => { const d = new FakeDriver({ pages: pages() }); d.browser = { provider, label: provider, honorsNoStartupWindow: true }; return d; };

test('doctor: a profile bound to another browser than the one doctor would use is ok but has a fix; a matching or unrecorded one has none', async () => {
  const h = boundHome('playwright-chromium');
  try {
    const checks = await runDoctor(h.home, withBrowser('ego-lite'), 'e2k', async () => 'Aqua') as DocCheck[];
    const g = profileCheck(checks, 'g');
    assert.equal(g.ok, true); assert.match(g.detail, /绑定 playwright-chromium，当前浏览器是 ego-lite/);
    assert.ok(g.fix !== undefined && g.fix.includes('--profile') && g.fix.includes('playwright-chromium'), g.fix);
    assert.equal(profileCheck(checks, 'default').fix, undefined);
    const same = await runDoctor(h.home, withBrowser('playwright-chromium'), 'e2k', async () => 'Aqua') as DocCheck[];
    assert.equal(profileCheck(same, 'g').fix, undefined); assert.match(profileCheck(same, 'g').detail, /绑定 playwright-chromium$/);
  } finally { h.cleanup(); }
});

test('doctor: with the kernel running the kernel\'s browser decides, not this CLI\'s driver', async () => {
  const h = boundHome('playwright-chromium');
  const k = await stubKernel(h.home, () => ({ ok: true, result: { version: '0.1.0', pid: 1, driver: { browser: { provider: 'ego-lite' } } } }));
  try {
    const checks = await runDoctor(h.home, withBrowser('playwright-chromium'), 'e2k', async () => 'Aqua') as DocCheck[];
    assert.ok(profileCheck(checks, 'g').fix !== undefined);
    assert.match(profileCheck(checks, 'g').detail, /当前浏览器是 ego-lite/);
  } finally { await k.close(); h.cleanup(); }
  const h2 = boundHome('ego-lite');
  const k2 = await stubKernel(h2.home, () => ({ ok: true, result: { version: '0.1.0', pid: 1, driver: { browser: { provider: 'ego-lite' } } } }));
  try {
    const checks = await runDoctor(h2.home, withBrowser('playwright-chromium'), 'e2k', async () => 'Aqua') as DocCheck[];
    assert.equal(profileCheck(checks, 'g').fix, undefined);
  } finally { await k2.close(); h2.cleanup(); }
});

test('start runs until the stop signal and cleans up', async () => {
  const t = io({ env: freshEnv }); const done = main(['start'], t);
  await until(() => existsSync(fresh.socket)); t.fireStopSignal();
  assert.equal(await done, 0); assert.ok(!existsSync(fresh.socket)); assert.ok(!existsSync(fresh.pidFile));
  assert.match(t.outText(), /Ctrl-C/);
});

test('a second stop signal while stopping exits at once with 1 instead of waiting for the deadline', async () => {
  const h = hangingDriver(pages(), { hangStop: true });
  const t = io({ env: freshEnv, makeDriver: async () => h.driver });
  const done = main(['start'], t);
  await until(() => existsSync(fresh.socket));
  void call(fresh, 'open', { url: 'http://localhost:5173/' }).catch(() => undefined);
  await until(() => h.opened());
  t.fireStopSignal();
  await until(() => t.outText().includes('正在停止内核'));
  assert.deepEqual(t.exits, []);                                 // 第一次信号：只是开始收尾
  const t0 = Date.now();
  t.fireStopSignal();
  assert.equal(await done, 1);
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual(t.exits, [1]);
  assert.ok(h.stops() >= 1);
  assert.ok(!existsSync(fresh.socket)); assert.ok(!existsSync(fresh.pidFile));
  assert.ok(!t.outText().includes('内核已停止'));
});

test('start refuses a second kernel on the same home (exit 2)', async () => {
  const t = io();
  assert.equal(await main(['start'], t), 2);
  assert.match(t.errText(), /内核已在运行/);
});

// 用真正的 realIo() 跑一次 main：标准输入是管道，不是终端。
function runReal(argv: string[], o: { env: NodeJS.ProcessEnv; stdin: string }): Promise<{ code: number | null; out: string; err: string }> {
  const script = `import { main, realIo } from './src/cli/main.ts';\nprocess.exitCode = await main(${JSON.stringify(argv)}, realIo());\n`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: o.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (s: string) => { out += s; });
  child.stderr.setEncoding('utf8').on('data', (s: string) => { err += s; });
  child.stdin.on('error', () => { /* 子进程不读完就退出：EPIPE */ });
  child.stdin.end(o.stdin);
  const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);   // 挂住（比如真把内核起来了）就算失败
  return new Promise((resolve) => { child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); }); });
}

// 起一个真实内核子进程，读到「内核已启动」后销毁父端的 stdout 读流（之后子进程再写就是 EPIPE），再发信号。
async function stopRealKernelAfterStdoutClosed(signal: NodeJS.Signals): Promise<{ code: number | null; err: string }> {
  const script = `import { main, realIo } from './src/cli/main.ts';\nprocess.exitCode = await main(['start'], realIo());\n`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: freshEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);   // 挂住就算失败
  let err = '';
  child.stderr.setEncoding('utf8').on('data', (s: string) => { err += s; });
  const closed = new Promise<number | null>((resolve) => { child.on('close', (code) => { clearTimeout(timer); resolve(code); }); });
  child.stdin.on('error', () => { /* 子进程先退出：EPIPE */ });
  child.stdin.end('');
  let seen = '';
  const started = new Promise<void>((resolve) => {
    child.stdout.setEncoding('utf8').on('data', (s: string) => { seen += s; if (seen.includes('内核已启动')) resolve(); });
  });
  try {
    await until(() => existsSync(fresh.socket));
    await started;
  } catch (e) { child.kill('SIGKILL'); throw e; }
  child.stdout.destroy();
  child.kill(signal);
  return { code: await closed, err };
}

test('realIo: start with piped stdin runs until SIGTERM', async () => {
  const script = `import { main, realIo } from './src/cli/main.ts';\nprocess.exitCode = await main(['start'], realIo());\n`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: freshEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);   // 挂住就算失败
  const closed = new Promise<number | null>((resolve) => { child.on('close', (code) => { clearTimeout(timer); resolve(code); }); });
  child.stdin.on('error', () => { /* 子进程先退出：EPIPE */ });
  child.stdin.end('');
  try {
    await until(() => existsSync(fresh.socket));
  } catch (e) { child.kill('SIGKILL'); throw e; }
  child.kill('SIGTERM');
  assert.equal(await closed, 0); assert.ok(!existsSync(fresh.socket)); assert.ok(!existsSync(fresh.pidFile));
});

test('realIo: SIGTERM after the stdout reader is gone still stops cleanly (no EPIPE crash)', async () => {
  const r = await stopRealKernelAfterStdoutClosed('SIGTERM');
  assert.equal(r.code, 0); assert.doesNotMatch(r.err, /EPIPE|Unhandled/);
  assert.ok(!existsSync(fresh.socket)); assert.ok(!existsSync(fresh.pidFile));
});

test('realIo: SIGHUP takes the same clean-up path', async () => {
  const r = await stopRealKernelAfterStdoutClosed('SIGHUP');
  assert.equal(r.code, 0); assert.doesNotMatch(r.err, /EPIPE|Unhandled/);
  assert.ok(!existsSync(fresh.socket)); assert.ok(!existsSync(fresh.pidFile));
});

test('realIo: an oversized --stdin is refused before it is parsed', async () => {
  const r = await runReal(['step', 's-000000', '--stdin'], { env: emptyEnv, stdin: '[' + ' '.repeat(MAX_OPS_BYTES) + ']' });
  assert.equal(r.code, 2); assert.match(r.err, new RegExp(`标准输入最多 ${MAX_OPS_BYTES} 字节`));
});

describe('terminal control characters from the page never reach the terminal', () => {
  const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

  test('a CSI sequence in a mismatch actual and an OSC 52 sequence in console text are escaped', async () => {
    const r = await call(kernelTmp.home, 'open', { url: 'http://localhost:5173/hostile', name: 'hostile' });
    assert.ok(r.ok); const hostileSid = (r.result as OpenResult).session;
    const t = io();
    const ops = '[{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Nope"},{"op":"console"}]';
    assert.equal(await main(['step', hostileSid, ops], t), 10);
    const text = t.outText();
    assert.ok(!text.includes(ESC), 'no raw ESC byte in the output');
    assert.ok(!RAW_CONTROL.test(text), 'no raw control character other than the line break');
    assert.ok(text.includes('实测=fake\\x1b[2K\\x1b[1A\\x9b31m'));
    assert.ok(text.includes('clip\\x1b]52;c;aGk=\\x07'));
    assert.equal(text.split('\n').length, 4);           // 汇总、不符、console 标题、console 内容：页面没能多出一行
    await call(kernelTmp.home, 'close', { session: hostileSid });
  });

  test('open escapes the title and the snapshot', async () => {
    const t = io();
    assert.equal(await main(['open', 'http://localhost:5173/hostile', '--name', 'hostile2'], t), 0);
    const text = t.outText();
    assert.ok(!text.includes(ESC) && !RAW_CONTROL.test(text));
    assert.ok(text.includes('标题 title\\x1b[2K'));
    assert.ok(text.includes('- text "snap\\x1b[1A"'));
  });
});

// ---- --profile：按域名组选 profile、借用（M2b 任务 6） ----

const PROFILE_RULES = JSON.stringify({ version: 1, rules: [{ match: 'a.example.com', mode: 'readonly' }], loginHosts: [],
  groups: [{ name: 'a', hosts: ['a.example.com'], loginHosts: ['sso.example.org'] }, { name: 'b', hosts: ['b.example.com'] }] });

// 规则先批准好（走解析器的 approvePending，和内核同一条路径），再起一个独立的内核。
async function withGroupKernel(fn: (h: ReturnType<typeof makeTmpHome>, f: FakeDriver) => Promise<void>): Promise<void> {
  const h = makeTmpHome();
  const f = new FakeDriver({ pages: pages() });
  writeFileSync(h.home.rulesFile, PROFILE_RULES);
  approveRulesFile(h.home);
  const kernel = await startKernel({ focus: noFocus, home: h.home, driver: f, dialog: fakeDialog(choosingModeOnly('默认')) });   // localhost 上第一次登录问模式：回「默认」
  try { await fn(h, f); } finally { await kernel.stop(); h.cleanup(); }
}

test('open --profile: the domain\'s own group and slot, borrowing on an unlisted host, and the usage errors never echo what was given', async () => {
  await withGroupKernel(async (h, f) => {
    const run = async (args: string[]) => { const t = io({ env: h.env }); const code = await main(['open', ...args, '--json'], t); return { code, t }; };
    const own = await run(['http://a.example.com/']);
    assert.equal(own.code, 0); assert.deepEqual([JSON.parse(own.t.outText()).profile, JSON.parse(own.t.outText()).borrowed], ['a', false]);
    const slot = await run(['http://a.example.com/', '--profile', 'a/t1']);
    assert.equal(slot.code, 0); assert.equal(JSON.parse(slot.t.outText()).profile, 'a@t1');
    assert.deepEqual(f.launched.map((l) => l.name), ['a', 'a@t1']);
    const borrowed = await run(['http://localhost:5173/', '--profile', 'a']);
    assert.equal(borrowed.code, 0); assert.deepEqual([JSON.parse(borrowed.t.outText()).profile, JSON.parse(borrowed.t.outText()).borrowed], ['a', true]);
    const text = io({ env: h.env });
    assert.equal(await main(['open', 'http://localhost:5173/', '--profile', 'a'], text), 0);
    assert.ok(text.outText().split('\n').includes('借用组 a 的登录：发往 a 的写按那边的模式判；不核对账号'));
    const plain = io({ env: h.env }); assert.equal(await main(['open', 'http://localhost:5173/'], plain), 0);
    assert.ok(!plain.outText().includes('借用'));
    for (const args of [['http://a.example.com/', '--profile', 'b'], ['http://localhost:5173/', '--profile', 'nope'], ['http://localhost:5173/', '--profile', 'a/t1']]) {
      const bad = await run(args); assert.equal(bad.code, 2, args.join(' ')); assert.ok(!bad.t.outText().includes('nope'));
    }
    const shape = io({ env: h.env });
    assert.equal(await main(['open', 'http://localhost:5173/', '--profile', 'Not Valid Zq7x91'], shape), 2);
    assert.ok(!shape.errText().includes('Zq7x91'));
    assert.equal(await main(['open', 'http://localhost:5173/', '--profile'], io({ env: h.env })), 2);   // 缺值
    const help = io(); assert.equal(await main(['help'], help), 0);
    assert.match(help.outText(), /open <url> .*--profile <组>\[\/<槽>\]/); assert.match(help.outText(), /login <url> \[--profile <组>\[\/<槽>\]\]/);
  });
});

test('login --profile: the login window borrows or uses the group, and the record goes to that profile', async () => {
  await withGroupKernel(async (h, f) => {
    const t = io({ env: h.env, isTTY: true });
    assert.equal(await main(['login', 'http://localhost:5173/login.html', '--profile', 'a'], t), 0);
    assert.deepEqual(f.launched.map((l) => l.name), ['a']);
    assert.ok(existsSync(join(h.home.profilesDir, 'a.login.json')) && !existsSync(join(h.home.profilesDir, 'default.login.json')));
    assert.equal(await main(['login', 'http://a.example.com/login', '--profile', 'b'], io({ env: h.env, isTTY: true })), 2);
    assert.equal(await main(['login', 'http://localhost:5173/login.html', '--profile', 'a/t1'], io({ env: h.env, isTTY: true })), 2);
    assert.equal(f.launches, 1);
  });
});

test('formatOpen: the borrowed line is only printed for borrowed:true; an older kernel\'s reply (no borrowed) prints none', () => {
  const base = { session: 's-aaaaaa', name: 'session', url: 'http://localhost/', title: 't', mode: 'default' as const, runDir: '/r', snapshot: '', blocked: null, next: null, identity: null };
  assert.ok(formatOpen({ ...base, profile: 'a', borrowed: true }).includes('借用组 a 的登录'));
  assert.ok(!formatOpen({ ...base, profile: 'a', borrowed: false }).includes('借用'));
  assert.ok(!formatOpen(base as never).includes('借用'));
  assert.ok(formatOpen({ ...base, profile: 'a@t1', borrowed: true }).includes('借用组 a 的登录'));
});

test('formatOpen: always prints the profile key (also when not borrowed); an older kernel\'s reply (no profile) prints none; control characters cannot forge a line', () => {
  const base = { session: 's-aaaaaa', name: 'session', url: 'http://localhost/', title: 't', mode: 'default' as const, runDir: '/r', snapshot: '', blocked: null, next: null, identity: null };
  const lines = (o: object): string[] => formatOpen(o as never).split('\n');
  assert.ok(lines({ ...base, profile: 'default', borrowed: false }).includes('profile: default'));
  assert.ok(lines({ ...base, profile: 'a@t1', borrowed: false }).includes('profile: a@t1'));
  const borrowed = lines({ ...base, profile: 'a', borrowed: true });
  assert.ok(borrowed.includes('profile: a') && borrowed.some((l) => l.startsWith('借用组 a')));
  assert.ok(!formatOpen(base as never).includes('profile:'));
  assert.ok(!lines({ ...base, profile: 'a\nmode: x', borrowed: false }).includes('mode: x'));
});

test('formatOpen: an identity mismatch gets a conspicuous first line (no page text); ok, skipped, null and an older kernel\'s reply (no identity) print none', () => {
  const base = { session: 's-aaaaaa', name: 'session', url: 'http://localhost/', title: 't', mode: 'default' as const, runDir: '/r', snapshot: '', blocked: null, next: null, profile: 'a', borrowed: false };
  const out = formatOpen({ ...base, identity: 'mismatch' });
  assert.ok(out.split('\n')[0]!.startsWith('!! 身份探针没通过'));
  assert.ok(out.split('\n')[0]!.includes('重新探'), 'it may only be a page that has not rendered yet, so the line says both cases');
  for (const identity of ['ok', 'skipped', null] as const) assert.ok(!formatOpen({ ...base, identity }).includes('身份探针'));
  assert.ok(!formatOpen(base as never).includes('身份探针'));
});

test('open and step with an identity probe: a mismatch is exit 22 at open (the session stays open, with the conspicuous line), step is 22 with the stop message, ok is 0; no page text on screen', async () => {
  const h = makeTmpHome();
  const rules = JSON.stringify({ version: 1, rules: [], loginHosts: [], groups: [{ name: 'a', hosts: ['a.example.com', 'c.example.com'], identity: { selector: '#acct', expect: 'Test Tenant' } }] });
  writeFileSync(h.home.rulesFile, rules);
  approveRulesFile(h.home);
  const el = (text: string): FakePageSpec => ({ elements: { 'css=#acct': { text, count: 1 } } });
  const f = new FakeDriver({ pages: { 'http://a.example.com/': el('Test Tenant'), 'http://c.example.com/': el('Zq7x91 Other') } });
  const kernel = await startKernel({ focus: noFocus, home: h.home, driver: f, dialog: fakeDialog() });
  try {
    const good = io({ env: h.env });
    assert.equal(await main(['open', 'http://a.example.com/', '--json'], good), 0);
    assert.equal(JSON.parse(good.outText()).identity, 'ok');
    const bad = io({ env: h.env });
    assert.equal(await main(['open', 'http://c.example.com/'], bad), 22);
    assert.ok(bad.outText().split('\n')[0]!.startsWith('!! 身份探针没通过'));
    assert.ok(!bad.outText().includes('Zq7x91'));
    const id = /s-[0-9a-f]{6}/.exec(bad.outText())![0];
    const step = io({ env: h.env });
    assert.equal(await main(['step', id, '[{"op":"snapshot"}]'], step), 22);
    assert.ok(step.errText().includes('身份探针不符：组 a 期望「Test Tenant」，页面上不是'));
    assert.ok(!step.errText().includes('Zq7x91') && !step.outText().includes('Zq7x91'));
  } finally { await kernel.stop(); h.cleanup(); }
});

test('login end: cross-group navigations that were blocked get their own sentence and are not blamed on the read-only rules; read-only blocks keep theirs', async () => {
  await withGroupKernel(async (h, f) => {
    const run = async (profile: string[], act: (pageId: string) => Promise<void>): Promise<string> => {
      const t = io({ env: h.env, isTTY: true });
      t.stdin.readLine = async () => { await act(f.openPages().at(-1)!); return ''; };
      assert.equal(await main(['login', 'http://localhost:5173/login.html', ...profile], t), 0);
      return t.outText();
    };
    const navTo = (pageId: string, url: string) => f.emitRequest({ pageId, method: 'GET', url, topUrl: url, isNavigation: true, topFrame: true });
    const postTo = (pageId: string, url: string) => f.emitRequest({ pageId, method: 'POST', url, topUrl: 'http://localhost:5173/login.html', body: '{}', contentType: 'application/json' });
    // 只有跨组导航被拦：没有「只读规则」那句
    const onlyCross = await run([], async (p) => { assert.equal((await navTo(p, 'http://b.example.com/')).action, 'fulfill'); });
    assert.match(onlyCross, /1 次跳到别的组的导航被拦：这个登录窗口只能用本组的域名和 loginHosts 里的主机/);
    assert.ok(!onlyCross.includes('只读规则拦下'));
    // 两样都有：借用 a 的登录，本地页面写只读的 a 主机（拦），再跳去 b（拦）
    const both = await run(['--profile', 'a'], async (p) => {
      assert.equal((await postTo(p, 'http://a.example.com/api')).action, 'fulfill');
      assert.equal((await navTo(p, 'http://b.example.com/')).action, 'fulfill');
      assert.equal((await navTo(p, 'http://b.example.com/2')).action, 'fulfill');
    });
    assert.match(both, /1 条写被只读规则拦下/); assert.match(both, /2 次跳到别的组的导航被拦/);
    // 什么都没拦：两句都没有
    const none = await run([], async () => {});
    assert.ok(!none.includes('只读规则拦下') && !none.includes('跳到别的组'));
  });
});

test('step --allow: unreadable or non-write declarations are usage errors that send nothing; a good one is 21 until a person approves, then the step runs', async () => {
  await withRules(null, async (h) => {
    const dialog = fakeDialog((r) => ({ kind: 'button', button: r.buttons.includes('放行') ? '放行' : '拒绝' }));
    const kk = await startKernel({ focus: noFocus, home: h.home, driver: new FakeDriver({ pages: pages() }), dialog });
    try {
      const o = io({ env: h.env }); assert.equal(await main(['open', 'http://localhost:5173/', '--json'], o), 0);
      const sid = (JSON.parse(o.outText()) as { session: string }).session;
      const ops = '[{"op":"snapshot"}]';
      const allow = '[{"method":"POST","url":"http://localhost:5173/api/items","operation":"Save"}]';
      for (const bad of ['not json', '{}', '[{"method":"GET","url":"http://localhost:5173/x"}]', '[{"method":"POST","url":"http://localhost:5173/x?y=1"}]',
        '[{"method":"POST","url":"http://localhost:5173/x","operation":"a-b"}]']) {
        assert.equal(await main(['step', sid, ops, '--allow', bad], io({ env: h.env })), 2, bad);
      }
      assert.equal(await main(['step', sid, ops, '--allow'], io({ env: h.env })), 2);
      assert.equal(dialog.requests.length, 0, 'nothing reached the dialog');
      const first = io({ env: h.env }); assert.equal(await main(['step', sid, ops, '--allow', allow], first), 21);
      assert.match(first.errText(), /等人在弹框里批准：放行写请求的声明/);
      let again = io({ env: h.env });                                                                                  // 假对话框在后台答复：重试到成功为止
      for (let i = 0; i < 200 && await main(['step', sid, ops, '--allow', allow, '--json'], again = io({ env: h.env })) !== 0; i++) await sleep(10);
      assert.equal(JSON.parse(again.outText()).exit, 0);
      assert.equal(dialog.requests.length, 1);
      assert.match(dialog.requests[0]!.lines.join('\n'), /POST http:\/\/localhost:5173\/api\/items（只放行 operation Save）/);
      assert.equal(await main(['step', sid, '--stdin', '--allow', allow], io({ env: h.env, stdinText: ops })), 0);   // 已批准：不再弹框
      assert.equal(dialog.requests.length, 1);
      assert.equal((await call(h.home, 'close', { session: sid })).ok, true);
    } finally { await kk.stop(); }
  });
});

// ---- 登录前的弹框确认和「问一句模式」（M2b 任务 11） ----

const PROMPT_RE = /^请在弹出的对话框里选择（请求 a-[0-9a-f]{6}）$/gm;
const NEW_LOGIN = 'http://app.example.com/login.html';

// 一个自己的内核和 home（没有规则文件）：对话框的答复由 answer 决定；fn 跑完停内核。
async function withChoiceKernel(dialog: ReturnType<typeof fakeDialog> | typeof noDialog, fn: (h: ReturnType<typeof makeTmpHome>, f: FakeDriver, store: () => ApprovalStore) => Promise<void>): Promise<void> {
  const h = makeTmpHome();
  const f = new FakeDriver({ pages: pages() });
  const kk = await startKernel({ focus: noFocus, home: h.home, driver: f, dialog });
  try { await fn(h, f, () => ApprovalStore.open(h.home.approvalsFile, () => {})); } finally { await kk.stop(); h.cleanup(); }
}

test('login on an unlisted host: two 21s then the person answers: the prompt is printed once, the window opens after the third try, Enter ends it', async () => {
  let release = (): void => {};
  const dialog = fakeDialog(() => new Promise((resolve) => { release = () => { resolve({ kind: 'button', button: '默认' }); }; }));
  await withChoiceKernel(dialog, async (h, f) => {
    const t = io({ env: h.env, isTTY: true, stdinText: '\n', onSleep: (n) => { if (n === 2) release(); } });
    assert.equal(await main(['login', NEW_LOGIN], t), 0);
    assert.deepEqual(t.clockLog.slept, [2000, 2000], 'two waits of two seconds, then it went through');
    assert.equal((t.outText().match(PROMPT_RE) ?? []).length, 1, t.outText());
    assert.match(t.outText(), /按回车/); assert.match(t.outText(), /登录页已关闭/);
    assert.equal(dialog.requests.length, 1);
    assert.equal(f.openPages().length, 0, 'the login page was closed again');
  });
});

test('login on an unlisted host and nobody answers: it retries every 2 seconds for 120 seconds (fake clock), says so, and exits 21 without a window', async () => {
  const dialog = fakeDialog(() => new Promise(() => {}));
  await withChoiceKernel(dialog, async (h, f) => {
    const t = io({ env: h.env, isTTY: true });
    assert.equal(await main(['login', NEW_LOGIN], t), 21);
    assert.equal(t.clockLog.slept.length, 60); assert.ok(t.clockLog.slept.every((ms) => ms === 2000));
    assert.equal(t.clockLog.elapsed(), 120_000);
    assert.equal((t.outText().match(PROMPT_RE) ?? []).length, 1);
    assert.match(t.outText(), /^对话框超时，请重新运行 login$/m);
    assert.ok(!t.outText().includes('按回车'));
    assert.equal(dialog.requests.length, 1);
    assert.equal(f.calls.filter((c) => c.method === 'openPage').length, 0);
  });
});

test('login on an unlisted host picked "只读" in two steps: the prompt is printed once per request id and the 120 seconds start again for each id', async () => {
  // 第一步马上答「更严…」，第二步一直没人点：第一个 id 等了 2 秒，换成第二个 id 后重新计满 120 秒，才退出 21。
  const dialog = fakeDialog((r) => (r.title.startsWith('e2k：在新域名上登录（更严的模式）') ? new Promise<never>(() => {}) : { kind: 'button', button: '更严…' }));
  await withChoiceKernel(dialog, async (h, f) => {
    const t = io({ env: h.env, isTTY: true });
    assert.equal(await main(['login', NEW_LOGIN], t), 21);
    assert.equal(t.clockLog.slept.length, 61, 'one wait for the first request, then 60 for the second');
    assert.equal(t.clockLog.elapsed(), 122_000);
    const ids = t.outText().match(PROMPT_RE) ?? [];
    assert.equal(ids.length, 2, t.outText());
    assert.notEqual(ids[0], ids[1]);
    assert.match(t.outText(), /^对话框超时，请重新运行 login$/m);
    assert.equal(dialog.requests.length, 2);
    assert.equal(f.calls.filter((c) => c.method === 'openPage').length, 0);
  });
});

test('login on an unlisted host picked "不允许" in two steps: the window opens, rule list shows the stored deny, and --json says mode deny', async () => {
  const dialog = fakeDialog(choosingMode('不允许'));
  await withChoiceKernel(dialog, async (h, f) => {
    const t = io({ env: h.env, isTTY: true, stdinText: '\n' });
    assert.equal(await main(['login', NEW_LOGIN], t), 0);
    assert.equal((t.outText().match(PROMPT_RE) ?? []).length, 2, 'one prompt per step');
    assert.equal(dialog.requests.length, 2);
    assert.equal(f.openPages().length, 0, 'the login page was closed again');
    const list = io({ env: h.env }); assert.equal(await main(['rule', 'list'], list), 0);
    assert.match(list.outText(), /^登录时选的模式 {2}app\.example\.com {2}不允许$/m);
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 0);
    assert.deepEqual((JSON.parse(j.outText()) as { hostModes: unknown }).hostModes, [{ host: 'app.example.com', mode: 'deny' }]);
  });
});

test('login on an unlisted host: cancel is exit 2 after one retry; a kernel without dialogs is exit 22 at once with no wait and no prompt line; neither opens a window', async () => {
  for (const [dialog, want, text] of [[fakeDialog(choosingMode('不登录')), 2, /人取消了这次登录/], [noDialog, 22, /弹不出确认框/]] as const) {
    await withChoiceKernel(dialog, async (h, f) => {
      const t = io({ env: h.env, isTTY: true });
      assert.equal(await main(['login', NEW_LOGIN], t), want);
      const noBox = want === 22;
      assert.deepEqual(t.clockLog.slept, noBox ? [] : [2000]);
      assert.match(t.errText(), text);
      assert.equal((t.outText().match(PROMPT_RE) ?? []).length, noBox ? 0 : 1);
      assert.equal(f.calls.filter((c) => c.method === 'openPage').length, 0);
    });
  }
});

test('login picks the host mode once: the first login asks, the second one does not, and rule list shows the choice', async () => {
  const dialog = fakeDialog(choosingMode('只读'));
  await withChoiceKernel(dialog, async (h) => {
    assert.equal(await main(['login', NEW_LOGIN], io({ env: h.env, isTTY: true, stdinText: '\n' })), 0);
    const again = io({ env: h.env, isTTY: true, stdinText: '\n' });
    assert.equal(await main(['login', NEW_LOGIN], again), 0);
    assert.deepEqual(again.clockLog.slept, [], 'no 21 the second time');
    assert.equal(dialog.requests.length, 2, 'one box per step, none the second time');
    const list = io({ env: h.env }); assert.equal(await main(['rule', 'list'], list), 0);
    assert.match(list.outText(), /^登录时选的模式 {2}app\.example\.com {2}只读$/m);
  });
});

test('rule list shows the host choices and the remembered write declarations (text and --json), redacted, from the files only; nothing is written', async () => {
  const label = 'Ab1'.repeat(14);
  await withRules(null, async (h) => {
    ApprovalStore.open(h.home.approvalsFile, () => {}).update((r) => {
      r.hostModes['app.example.com'] = 'readonly'; r.hostModes[`${label}.example.org`] = 'default';
      r.writes['default/app.example.com'] = [{ method: 'POST', url: 'https://app.example.com/api/save', operation: null }, { method: 'POST', url: 'https://app.example.com/graphql', operation: 'SaveItem' }];
      return r;
    });
    const before = readFileSync(h.home.approvalsFile, 'utf8');
    const t = io({ env: h.env }); assert.equal(await main(['rule', 'list'], t), 0);
    assert.match(t.outText(), /^没有 rules\.json，所有域名都是默认模式$/m);
    assert.match(t.outText(), /^登录时选的模式 {2}app\.example\.com {2}只读$/m);
    assert.match(t.outText(), /^登录时选的模式 {2}\[REDACTED\]\.example\.org {2}默认$/m);
    assert.match(t.outText(), /^放行声明 {2}default\/app\.example\.com {2}POST https:\/\/app\.example\.com\/api\/save {2}整个地址$/m);
    assert.match(t.outText(), /^放行声明 {2}default\/app\.example\.com {2}POST https:\/\/app\.example\.com\/graphql {2}operation SaveItem$/m);
    assert.ok(!t.outText().includes(label));
    const j = io({ env: h.env }); assert.equal(await main(['rule', 'list', '--json'], j), 0);
    const r = JSON.parse(j.outText()) as { hostModes: unknown; writes: unknown };
    assert.deepEqual(r.hostModes, [{ host: 'app.example.com', mode: 'readonly' }, { host: '[REDACTED].example.org', mode: 'default' }]);
    assert.deepEqual(r.writes, [{ scope: 'default/app.example.com', method: 'POST', url: 'https://app.example.com/api/save', operation: null },
      { scope: 'default/app.example.com', method: 'POST', url: 'https://app.example.com/graphql', operation: 'SaveItem' }]);
    assert.ok(!j.outText().includes(label));
    assert.equal(readFileSync(h.home.approvalsFile, 'utf8'), before, 'rule list wrote nothing');
  });
});

// ---- open --allow：不允许的域名上的放行清单（M3 任务 4） ----

async function withDenyKernel(fn: (h: ReturnType<typeof makeTmpHome>) => Promise<void>): Promise<void> {
  const h = makeTmpHome();
  writeFileSync(h.home.rulesFile, JSON.stringify({ version: 1, rules: [{ match: 'localhost', mode: 'deny' }] }));
  approveRulesFile(h.home);
  const kernel = await startKernel({ focus: noFocus, home: h.home, driver: new FakeDriver({ pages: pages() }), dialog: fakeDialog(answeringDeny('可写')) });
  try { await fn(h); } finally { await kernel.stop(); h.cleanup(); }
}

test('open --allow passes the declarations and prints the grant line (text and --json)', async () => {
  await withDenyKernel(async (h) => {
    const allow = JSON.stringify([{ method: 'POST', url: 'http://localhost:5173/api/save' }, { method: 'DELETE', url: 'http://localhost:5173/api/x', operation: 'Drop' }]);
    const first = io({ env: h.env });
    assert.equal(await main(['open', 'http://localhost:5173/', '--allow', allow], first), 21);   // 弹框，等人点
    await sleep(50);
    const text = io({ env: h.env });
    assert.equal(await main(['open', 'http://localhost:5173/', '--allow', allow], text), 0);
    assert.ok(text.outText().split('\n').includes('不允许的域名：经人批准，可写（放行 2 条）'), text.outText());
    await sleep(50);
    const json = io({ env: h.env });
    assert.equal(await main(['open', 'http://localhost:5173/', '--allow', allow, '--json'], json), 21);
    await sleep(50);
    const again = io({ env: h.env });
    assert.equal(await main(['open', 'http://localhost:5173/', '--allow', allow, '--json'], again), 0);
    assert.deepEqual((JSON.parse(again.outText()) as OpenResult).grant, { mode: 'writable', allow: 2 });
    const help = io(); assert.equal(await main(['help'], help), 0);
    assert.match(help.outText(), /open <url> .*--allow <JSON>/);
  });
});

test('formatOpen: the grant line says 只读 or 可写 with the count, and an open without a grant (or from an older kernel) prints none', () => {
  const base = { session: 's-aaaaaa', name: 'session', url: 'http://localhost/', title: 't', mode: 'readonly' as const, runDir: '/r', snapshot: '', blocked: null, next: null, identity: null, profile: 'default', borrowed: false };
  assert.ok(formatOpen({ ...base, grant: { mode: 'readonly', allow: 0 } }).split('\n').includes('不允许的域名：经人批准，只读'));
  assert.ok(formatOpen({ ...base, grant: { mode: 'writable', allow: 3 } }).split('\n').includes('不允许的域名：经人批准，可写（放行 3 条）'));
  assert.ok(!formatOpen({ ...base, grant: null }).includes('不允许的域名'));
  assert.ok(!formatOpen(base).includes('不允许的域名'));
});

test('open --allow with bad JSON, a wrong shape, or a missing value is a usage error that does not echo the input', async () => {
  for (const bad of [`[{"method":"POST","url":"http://localhost:5173/${secret}"`, secret, `{"method":"${secret}"}`, `[{"method":"POST","url":"http://localhost:5173/a","extra":"${secret}"}]`]) {
    const t = io(); assert.equal(await main(['open', 'http://localhost:5173/', '--allow', bad], t), 2);
    const all = t.outText() + t.errText();
    assert.ok(!all.includes(secret) && t.errText().length > 0, bad);
  }
  assert.equal(await main(['open', 'http://localhost:5173/', '--allow'], io()), 2);   // 缺值
});

// ---- save-case：在客户端读已脱敏的 result.json 导出用例，不需要内核 ----

test('a session really opened and closed through the kernel can be exported by save-case', async () => {
  const o = io(); assert.equal(await main(['open', 'http://localhost:5173/', '--name', 'e2e-export', '--json'], o), 0);
  const id = (JSON.parse(o.outText()) as OpenResult).session;
  assert.equal(await main(['step', id, '[{"op":"click","target":"e2"},{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Added"}]'], io()), 0);
  assert.equal(await main(['close', id], io()), 0);
  const out = join(realpathSync(mkdtempSync(join(tmpdir(), 'e2k-out-'))), 'real.json');
  try {
    const r = saveCase(kernelTmp.home, { session: id, out });
    assert.equal(r.exit, 0, JSON.stringify(r));
    const c = JSON.parse(readFileSync(out, 'utf8')) as { name: string; source: { session: string }; steps: { seq: number; op?: { op: string }; skip?: { op: string } }[] };
    assert.equal(c.name, 'e2e-export'); assert.equal(c.source.session, id);
    assert.equal(c.steps.length, 2);
    assert.equal(c.steps[0]?.op?.op ?? c.steps[0]?.skip?.op, 'click');   // 假驱动给不出稳定选择器：引用成了 skip
    assert.deepEqual(c.steps[1]?.op, { op: 'assert', kind: 'text', target: '#status', cmp: 'eq', expected: 'Added' });   // 整个 op 都要带出来，不只是名字
  } finally {
    rmSync(dirname(out), { recursive: true, force: true });
  }
});

describe('save-case', () => {
  const sc = makeTmpHome();
  after(() => { sc.cleanup(); });
  const scEnv = sc.env;
  const outDir = realpathSync(mkdtempSync(join(tmpdir(), 'e2k-out-')));
  after(() => { rmSync(outDir, { recursive: true, force: true }); });

  function resultFor(session: string, over: Record<string, unknown> = {}): Record<string, unknown> {
    const act = (seq: number, op: Record<string, unknown>, outcome: string): Record<string, unknown> => ({ seq, at: '2026-01-01T00:00:00.000Z', ms: 3, op, outcome });
    return {
      schema: 1, kernelVersion: '0.1.0', session, name: 'demo',
      start: { url: 'http://localhost:5173/', viewport: null, touch: false, profile: 'default', borrowed: false, deny: null, borrowDeny: null, readonly: false },
      actions: [act(1, { op: 'snapshot' }, 'ok'), act(2, { op: 'click', target: '#go' }, 'ok'), act(3, { op: 'eval', js: '1' }, 'ok')],
      writes: { allowed: [], blocked: [], unattributed: [] }, declarations: [], findings: [],
      ...over,
    };
  }

  // 在状态目录里放一份记录：result 是 null 时只建目录，不写 result.json（会话还没 close）。
  // 真实布局：runs/<会话名>/<时间戳>-<id>/（内核 sessions.ts 就这么落盘）。
  function putRun(session: string, stamp: string, result: Record<string, unknown> | null, name = 'demo'): string {
    const dir = join(sc.home.runsDir, name, `${stamp}-${session}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (result !== null) writeFileSync(join(dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    return dir;
  }

  let n = 0;
  const outPath = (): string => join(outDir, `case-${++n}.json`);
  const jsonOf = (t: TestIo): Record<string, unknown> => JSON.parse(t.outText()) as Record<string, unknown>;

  test('save-case writes the case file 0600 and refuses to overwrite', async () => {
    putRun('s-a00001', '20260101-000000', resultFor('s-a00001'));
    const out = outPath();
    const t = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00001', '--out', out, '--json'], t), 0, t.errText());
    assert.deepEqual(jsonOf(t), { path: out, steps: 1, skipped: 0, containsWrites: false });
    assert.equal(statSync(out).mode & 0o777, 0o600);
    const written = readFileSync(out, 'utf8');
    assert.ok(written.endsWith('}\n') && written.includes('\n  "e2kCase": 1'), 'two-space indent');
    const c = JSON.parse(written) as { steps: { seq: number }[]; name: string };
    assert.deepEqual(c.steps.map((s) => s.seq), [2]);
    assert.equal(c.name, 'demo');
    // 文件已存在：拒绝，原文件不变
    const again = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00001', '--out', out], again), 2);
    assert.equal(readFileSync(out, 'utf8'), written);
    // 人读的输出
    const human = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00001', '--out', outPath()], human), 0);
    assert.match(human.outText(), /共 1 步，其中 0 步不能重放/);
  });

  test('save-case --steps picks exactly those steps, and a missing sequence number is a usage error', async () => {
    putRun('s-a00002', '20260101-000000', resultFor('s-a00002'));
    const out = outPath();
    const t = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00002', '--out', out, '--steps', '[1,3]', '--json'], t), 0, t.errText());
    assert.deepEqual(jsonOf(t), { path: out, steps: 2, skipped: 1, containsWrites: false });
    const bad = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00002', '--out', outPath(), '--steps', '[9]'], bad), 2);
    for (const steps of ['not json', '{"a":1}', '[1,"2"]']) assert.equal(await main(['save-case', 's-a00002', '--out', outPath(), '--steps', steps], io({ env: scEnv })), 2, steps);
  });

  test('save-case before close is a usage error', async () => {
    putRun('s-a00003', '20260101-000000', null);
    const out = outPath();
    const t = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00003', '--out', out], t), 2);
    assert.match(t.errText(), /close/);
    assert.ok(!existsSync(out));
    const none = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00004', '--out', out], none), 2);
    assert.match(none.errText(), /没有这个会话的记录/);
    assert.equal(await main(['save-case', 'nope', '--out', out], io({ env: scEnv })), 2);
  });

  test('save-case --out without .json is a usage error', async () => {
    putRun('s-a00005', '20260101-000000', resultFor('s-a00005'));
    for (const bad of [join(outDir, 'case'), join(outDir, 'case.txt'), join(outDir, 'case.json.bak'), '']) {
      assert.equal(await main(['save-case', 's-a00005', '--out', bad], io({ env: scEnv })), 2, bad);
    }
    assert.equal(await main(['save-case', 's-a00005'], io({ env: scEnv })), 2, 'no --out');
    assert.equal(await main(['save-case', '--out', outPath()], io({ env: scEnv })), 2, 'no session');
    assert.equal(await main(['save-case', 's-a00005', '--out', join(outDir, 'nodir', 'x.json')], io({ env: scEnv })), 2, 'missing parent directory');
    assert.deepEqual(readdirSync(outDir).filter((f) => !f.startsWith('case-')), []);
  });

  test('save-case --out through a symlink is refused', async () => {
    putRun('s-a00006', '20260101-000000', resultFor('s-a00006'));
    const target = join(outDir, 'link-target.json');
    const link = join(outDir, 'link-out.json');
    symlinkSync(target, link);
    assert.equal(await main(['save-case', 's-a00006', '--out', link], io({ env: scEnv })), 2);
    assert.ok(!existsSync(target), 'nothing written through the link');
    // 父目录是符号链接、指向别处：写到真实目录里，这是允许的；指向状态目录才拒绝（下一条）
    const realSub = join(outDir, 'real-sub');
    mkdirSync(realSub);
    const subLink = join(outDir, 'sub-link');
    symlinkSync(realSub, subLink);
    assert.equal(await main(['save-case', 's-a00006', '--out', join(subLink, 'c.json')], io({ env: scEnv })), 0);
    assert.ok(existsSync(join(realSub, 'c.json')));
  });

  test('save-case --out inside the state directory is refused, also through a symlinked parent', async () => {
    putRun('s-a00007', '20260101-000000', resultFor('s-a00007'));
    mkdirSync(join(sc.home.root, 'sub'), { recursive: true });
    const viaLink = join(outDir, 'to-home');
    symlinkSync(sc.home.root, viaLink);
    for (const bad of [join(sc.home.root, 'case.json'), join(sc.home.runsDir, 'case.json'), join(sc.home.root, 'sub', 'case.json'), join(viaLink, 'case.json'), join(viaLink, 'sub', 'case.json')]) {
      const t = io({ env: scEnv });
      assert.equal(await main(['save-case', 's-a00007', '--out', bad], t), 2, bad);
      assert.match(t.errText(), /状态目录/);
      assert.ok(!existsSync(bad), bad);
    }
  });

  test('save-case --out written with a different letter case than the state directory is refused too', async (t) => {
    putRun('s-a00012', '20260101-000000', resultFor('s-a00012'));
    const upper = join(dirname(sc.home.root), basename(sc.home.root).toUpperCase());
    if (upper === sc.home.root || !existsSync(upper)) { t.skip('this volume is case-sensitive'); return; }
    const out = join(upper, 'inside.json');
    const e = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00012', '--out', out], e), 2);
    assert.match(e.errText(), /状态目录/);
    assert.ok(!existsSync(join(sc.home.root, 'inside.json')));
  });

  test('save-case picks the newest run directory of a reused session id, and says close first when that one has no result.json', async () => {
    putRun('s-a00008', '20260101-000000', resultFor('s-a00008', { name: 'old-run' }));
    putRun('s-a00008', '20260202-000000', resultFor('s-a00008', { name: 'new-run' }));
    const out = outPath();
    assert.equal(await main(['save-case', 's-a00008', '--out', out], io({ env: scEnv })), 0);
    assert.equal((JSON.parse(readFileSync(out, 'utf8')) as { name: string }).name, 'new-run');
    putRun('s-a00008', '20260303-000000', null);   // 更新的一次会话还没 close
    const t = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00008', '--out', outPath()], t), 2);
    assert.match(t.errText(), /close/);
  });

  test('save-case finds the newest run of one id across session-name directories, and ignores a name directory that is a symlink', async () => {
    putRun('s-a00010', '20260101-000000', resultFor('s-a00010', { name: 'older' }), 'alpha');
    putRun('s-a00010', '20260505-000000', resultFor('s-a00010', { name: 'newer' }), 'beta');
    putRun('s-a00010', '20260303-000000', resultFor('s-a00010', { name: 'middle' }), 'gamma');
    const out = outPath();
    assert.equal(await main(['save-case', 's-a00010', '--out', out], io({ env: scEnv })), 0);
    assert.equal((JSON.parse(readFileSync(out, 'utf8')) as { name: string }).name, 'newer');
    // 会话名目录是符号链接：里面的记录不算（即使更新）
    const elsewhere = join(outDir, 'elsewhere');
    mkdirSync(join(elsewhere, '20260909-000000-s-a00011'), { recursive: true });
    writeFileSync(join(elsewhere, '20260909-000000-s-a00011', 'result.json'), JSON.stringify(resultFor('s-a00011')));
    symlinkSync(elsewhere, join(sc.home.runsDir, 'linked-name'));
    const t = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00011', '--out', outPath()], t), 2);
    assert.match(t.errText(), /没有这个会话的记录/);
    // 同一个 id 在最新的名下还没 close：先 close，不退回更旧的
    putRun('s-a00010', '20260606-000000', null, 'delta');
    const nc = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a00010', '--out', outPath()], nc), 2);
    assert.match(nc.errText(), /close/);
  });

  test('save-case refuses a record whose session id does not match, a result.json that is a symlink, and one that is not JSON', async () => {
    putRun('s-a00009', '20260101-000000', resultFor('s-a0000f'));
    assert.equal(await main(['save-case', 's-a00009', '--out', outPath()], io({ env: scEnv })), 2);
    const dir = putRun('s-a0000a', '20260101-000000', null);
    const real = join(outDir, 'real-result.json');
    writeFileSync(real, JSON.stringify(resultFor('s-a0000a')));
    symlinkSync(real, join(dir, 'result.json'));
    assert.equal(await main(['save-case', 's-a0000a', '--out', outPath()], io({ env: scEnv })), 2);
    const dir2 = putRun('s-a0000b', '20260101-000000', null);
    writeFileSync(join(dir2, 'result.json'), `{ "${secret}": `);
    const t = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a0000b', '--out', outPath()], t), 2);
    assert.ok(!t.errText().includes(secret));
  });

  test('save-case reports a refusal to export (declarations without seq) as usage, and reports containsWrites', async () => {
    putRun('s-a0000c', '20260101-000000', resultFor('s-a0000c', { declarations: [{ method: 'POST', url: 'http://localhost:5173/a', operation: null, approved: 'dialog' }] }));
    const t = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a0000c', '--out', outPath()], t), 2);
    assert.match(t.errText(), /旧版内核/);
    putRun('s-a0000d', '20260101-000000', resultFor('s-a0000d', { declarations: [{ method: 'POST', url: 'http://localhost:5173/a', operation: null, approved: 'dialog', seq: 2 }] }));
    const ok = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a0000d', '--out', outPath(), '--json'], ok), 0, ok.errText());
    assert.equal(jsonOf(ok).containsWrites, true);
    const human = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-a0000d', '--out', outPath()], human), 0);
    assert.match(human.outText(), /写/);
  });

  test('save-case --help text lists the command, and save-case with --json prints one error object on failure', async () => {
    const h = io(); assert.equal(await main(['help'], h), 0);
    assert.match(h.outText(), /save-case <会话> --out <文件> \[--steps <JSON>\]/);
    const t = io({ env: scEnv });
    assert.equal(await main(['save-case', 's-ffffff', '--out', outPath(), '--json'], t), 2);
    const e = jsonOf(t).error as { code: string; message: string };
    assert.equal(e.code, 'usage');
  });
});

// ---- result：在客户端读已脱敏的 result.json，不需要内核（R22） ----

describe('result', () => {
  const rs = makeTmpHome();
  after(() => { rs.cleanup(); });
  const env = rs.env;
  const jsonOf = (t: TestIo): Record<string, unknown> => JSON.parse(t.outText()) as Record<string, unknown>;

  function resultFor(session: string, over: Record<string, unknown> = {}): Record<string, unknown> {
    const act = (seq: number, op: Record<string, unknown>, outcome: string): Record<string, unknown> => ({ seq, at: '2026-01-01T00:00:00.000Z', ms: 3, op, outcome });
    return {
      schema: 1, kernelVersion: '0.1.0', session, name: 'demo', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z', closedBy: 'agent',
      start: { url: 'http://localhost:5173/', viewport: null, touch: false, profile: 'default', borrowed: false, deny: null, borrowDeny: null, readonly: false },
      verdict: { value: 'pass', because: 'looks fine' }, findings: [{ text: 'a finding' }], notDone: [], superseded: [],
      tallies: { ok: 1, match: 0, mismatch: 0, failed: 1, notRun: 1 }, consistency: 'conflict', conflicts: ['unresolved-failed', 'unresolved-not-run'],
      modes: [{ at: '2026-01-01T00:00:00.000Z', host: 'localhost', mode: 'default', reason: 'no-rule', rulesHash: null, pendingRulesHash: null }],
      actions: [act(1, { op: 'snapshot' }, 'ok'), act(2, { op: 'click', target: '#go' }, 'failed'), act(3, { op: 'click', target: '#next' }, 'not-run')],
      writes: { allowed: [{ id: 'r1', url: 'http://localhost/a' }], blocked: [], unattributed: [], summary: [{ host: 'localhost', method: 'POST', graphql: null, allowed: 1, blocked: 0 }],
        blockedSummary: [{ host: 'localhost', method: 'POST', reason: 'method', count: 2, unattributed: false }] },
      declarations: [{ method: 'POST', url: 'http://localhost/a', operation: null, approved: 'dialog', seq: 1 }],
      ...over,
    };
  }
  function putRun(session: string, stamp: string, result: Record<string, unknown> | null, name = 'demo'): string {
    const dir = join(rs.home.runsDir, name, `${stamp}-${session}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (result !== null) writeFileSync(join(dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    return dir;
  }

  test('result --brief --json keeps exactly verdict, tallies, failed and not-run actions, blockedSummary, modes, conflicts, runDir and startedAt', async () => {
    putRun('s-abc123', '20260101-000000', resultFor('s-abc123'));
    const t = io({ env });
    assert.equal(await main(['result', 's-abc123', '--brief', '--json'], t), 0, t.errText());
    const j = jsonOf(t);
    assert.deepEqual(Object.keys(j).sort(), ['actions', 'conflicts', 'modes', 'runDir', 'startedAt', 'tallies', 'verdict', 'writes']);
    assert.equal(j.runDir, '20260101-000000-s-abc123');
    assert.equal(j.startedAt, '2026-01-01T00:00:00.000Z');
    assert.deepEqual((j.actions as { seq: number }[]).map((a) => a.seq), [2, 3], 'only the failed and the not-run ones');
    assert.deepEqual(Object.keys(j.writes as object), ['blockedSummary']);
    assert.deepEqual(j.conflicts, ['unresolved-failed', 'unresolved-not-run']);
    assert.deepEqual(j.verdict, { value: 'pass', because: 'looks fine' });
    assert.equal(t.outText().includes('looks fine') && !t.outText().includes('a finding'), true, 'findings and declarations are not in the brief');
  });

  test('result without --brief --json prints the whole record, plus the run directory name', async () => {
    putRun('s-abc124', '20260101-000000', resultFor('s-abc124'));
    const t = io({ env });
    assert.equal(await main(['result', 's-abc124', '--json'], t), 0, t.errText());
    const j = jsonOf(t);
    assert.equal(j.runDir, '20260101-000000-s-abc124');
    assert.equal((j.actions as unknown[]).length, 3);
    assert.ok('declarations' in j && 'findings' in j);
  });

  test('a result.json that has its own runDir key cannot replace the computed directory name', async () => {
    putRun('s-abc12e', '20260101-000000', resultFor('s-abc12e', { runDir: '/elsewhere/not-this' }));
    const t = io({ env });
    assert.equal(await main(['result', 's-abc12e', '--json'], t), 0, t.errText());
    assert.equal(jsonOf(t).runDir, '20260101-000000-s-abc12e');
    assert.equal(t.outText().includes('/elsewhere'), false);
  });

  test('a session id used by two runs gives the newest one, and runDir names that directory', async () => {
    putRun('s-abc125', '20260101-000000', resultFor('s-abc125', { startedAt: '2026-01-01T00:00:00.000Z', verdict: { value: 'fail' } }));
    putRun('s-abc125', '20260202-030405', resultFor('s-abc125', { startedAt: '2026-02-02T03:04:05.000Z', verdict: { value: 'pass' } }), 'other-name');
    const t = io({ env });
    assert.equal(await main(['result', 's-abc125', '--brief', '--json'], t), 0, t.errText());
    const j = jsonOf(t);
    assert.equal(j.runDir, '20260202-030405-s-abc125');
    assert.equal(j.startedAt, '2026-02-02T03:04:05.000Z');
    assert.deepEqual(j.verdict, { value: 'pass' });
  });

  test('the text output starts with the run directory name and startedAt, and lists what the brief keeps', async () => {
    putRun('s-abc126', '20260101-000000', resultFor('s-abc126'));
    const t = io({ env });
    assert.equal(await main(['result', 's-abc126', '--brief'], t), 0, t.errText());
    const lines = t.outText().split('\n');
    assert.equal(lines[0], '20260101-000000-s-abc126 开始于 2026-01-01T00:00:00.000Z');
    const text = t.outText();
    for (const s of ['结论 pass', '执行失败', '未执行', '#go', '#next', '被拦下的写', 'method', '模式', '矛盾']) assert.ok(text.includes(s), s);
    const full = io({ env });
    assert.equal(await main(['result', 's-abc126'], full), 0, full.errText());
    assert.equal(full.outText().split('\n')[0], lines[0]);
  });

  test('a session that is not closed yet is a usage error saying close first; an unknown or malformed id is a usage error that does not echo it', async () => {
    putRun('s-abc127', '20260101-000000', null);
    const t = io({ env });
    assert.equal(await main(['result', 's-abc127', '--brief'], t), 2);
    assert.match(t.errText(), /会话要先 close/);
    const none = io({ env });
    assert.equal(await main(['result', 's-abc128'], none), 2);
    assert.match(none.errText(), /没有这个会话的记录/);
    for (const bad of [`../${secret}`, `s-${secret}`, 's-ABC123', 's-abc123/../x']) {
      const b = io({ env });
      assert.equal(await main(['result', bad, '--json'], b), 2, bad);
      assert.ok(!(b.outText() + b.errText()).includes(secret), bad);
    }
    assert.equal(await main(['result'], io({ env })), 2, 'no session');
    assert.equal(await main(['result', 's-abc123', 's-abc124'], io({ env })), 2, 'two sessions');
    assert.equal(await main(['result', 's-abc123', '--bogus'], io({ env })), 2, 'unknown option');
  });

  test('a result.json that is a symlink, not JSON, or for another session id is refused without echoing its content', async () => {
    const dir = putRun('s-abc129', '20260101-000000', null);
    const outside = join(rs.home.root, 'outside.json');
    writeFileSync(outside, JSON.stringify(resultFor('s-abc129')));
    symlinkSync(outside, join(dir, 'result.json'));
    assert.equal(await main(['result', 's-abc129', '--brief'], io({ env })), 2);
    const dir2 = putRun('s-abc12a', '20260101-000000', null);
    writeFileSync(join(dir2, 'result.json'), `{ "${secret}": `);
    const t = io({ env });
    assert.equal(await main(['result', 's-abc12a'], t), 2);
    assert.ok(!(t.outText() + t.errText()).includes(secret));
    putRun('s-abc12b', '20260101-000000', resultFor('s-abc12f'));
    assert.equal(await main(['result', 's-abc12b'], io({ env })), 2);
  });

  test('an older record with missing fields still gives a brief with the same keys', async () => {
    putRun('s-abc12c', '20260101-000000', { schema: 1, session: 's-abc12c', actions: [{ seq: 1, at: 'x', ms: 1, op: { op: 'click' }, outcome: 'failed' }] });
    const t = io({ env });
    assert.equal(await main(['result', 's-abc12c', '--brief', '--json'], t), 0, t.errText());
    const j = jsonOf(t);
    assert.deepEqual(Object.keys(j).sort(), ['actions', 'conflicts', 'modes', 'runDir', 'startedAt', 'tallies', 'verdict', 'writes']);
    assert.equal(j.verdict, null); assert.equal(j.startedAt, null); assert.deepEqual(j.modes, []); assert.deepEqual(j.conflicts, []);
    assert.deepEqual(j.writes, { blockedSummary: [] });
    const text = io({ env });
    assert.equal(await main(['result', 's-abc12c', '--brief'], text), 0, text.errText());
  });

  test('terminal control characters in the record are not printed raw in the text output', async () => {
    putRun('s-abc12d', '20260101-000000', resultFor('s-abc12d', { verdict: { value: 'fail', because: 'bad\u001b[2Jx' } }));
    const t = io({ env });
    assert.equal(await main(['result', 's-abc12d', '--brief'], t), 0, t.errText());
    assert.ok(!t.outText().includes('\u001b'));
  });

  test('help lists result, and it is not an MCP tool', async () => {
    const h = io(); assert.equal(await main(['help'], h), 0);
    assert.match(h.outText(), /result <会话> \[--brief\] \[--json\]/);
    assert.match(h.outText(), /工具 open、step、close、run、save_case、status、doctor、rule_list；/);
  });
});
