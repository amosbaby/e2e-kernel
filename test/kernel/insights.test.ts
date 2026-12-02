import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../../src/cli/main.ts';
import type { Io } from '../../src/cli/main.ts';
import { RULES } from '../../src/insights/analyze.ts';
import { EVENT_SPECS, EVENTS_DIR, EVENTS_FILE, parseEvent, readEvents } from '../../src/insights/events.ts';
import { noFocus } from '../../src/kernel/focus.ts';
import { startKernel } from '../../src/kernel/server.ts';
import type { KernelHandle } from '../../src/kernel/server.ts';
import { E2kError } from '../../src/shared/errors.ts';
import type { Home } from '../../src/shared/paths.ts';
import { FakeDriver } from '../support/fake-driver.ts';
import type { FakePageSpec } from '../support/fake-driver.ts';
import { fakeDialog } from '../support/fake-dialog.ts';
import type { FakeDialog } from '../support/fake-dialog.ts';
import { approveRulesFile } from '../support/approve-rules.ts';
import { makeTmpHome } from '../support/tmp-home.ts';

// insights 的端到端白名单测试：真内核（假驱动）加真 CLI，会话里塞满 URL、选择器、eval 源码、fill 值、页面文字，
// 然后查事件文件里一样都没有；关掉就什么都不写；写不进去也不改任何命令的退出码；不触发弹框、不碰规则和批准文件。
// 夹具里的主机只用 localhost 和 example 族，令牌样的字符串运行时拼。

const FILL_VALUE = ['fv', 'Mp3', 'w88', 'Rt'].join('-');
const TOKENISH = ['tk', 'Zq7', 'x91', 'Lk', '4f2a'].join('_');
const EVAL_SRC = 'document.querySelector("#evalsrc-marker").click()';
const PAGE_TEXT = 'PageTextMarker for a visitor';
const PAGE_TITLE = 'TitleMarker Dashboard';
const SESSION_NAME = 'name-marker';
const CLAIM = 'claim-marker';
const BASIS = 'basis-marker';
const NOT_DONE = 'notdone-marker';
const WHY = 'because-marker';
const FORBIDDEN = ['://', 'http', 'localhost', '5173', 'example', '#field', '#gone', '#selector', 'evalsrc', 'document.', 'PageTextMarker', 'TitleMarker', SESSION_NAME,
  FILL_VALUE, TOKENISH, CLAIM, BASIS, NOT_DONE, WHY, 'marker', 'graphql', '/api'];

const PAGES: Record<string, FakePageSpec> = {
  'http://localhost:5173/': {
    title: PAGE_TITLE, snapshot: '- button "Add" [ref=e2]', evalResult: PAGE_TEXT, console: [{ level: 'log', text: PAGE_TEXT }],
    elements: { e2: {}, '#field': { text: PAGE_TEXT }, '#gone': { failWith: 'not-found' }, '#selector-marker': { text: PAGE_TEXT } },
  },
  'http://localhost:5173/down': { gotoFailWith: 'timeout' },
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

interface Rig { tmp: ReturnType<typeof makeTmpHome>; fake: FakeDriver; dialog: FakeDialog; kernel: KernelHandle }

// 一个内核加它的 home。kernelEnv 不给就按本进程的环境（没设 E2K_INSIGHTS，即开）；给了就在启动那一刻放进 process.env（内核只在启动时读一次）。
async function rig(o: { kernelInsights?: string; before?: (home: Home) => void } = {}): Promise<Rig> {
  const tmp = makeTmpHome();
  delete tmp.env.E2K_INSIGHTS;   // 开发者的 shell 里设了也不影响：开关只由这里的参数定
  const fake = new FakeDriver({ pages: PAGES });
  const dialog = fakeDialog();
  o.before?.(tmp.home);
  const saved = process.env.E2K_INSIGHTS;
  if (o.kernelInsights !== undefined) process.env.E2K_INSIGHTS = o.kernelInsights; else delete process.env.E2K_INSIGHTS;
  let kernel: KernelHandle;
  try {
    kernel = await startKernel({ focus: noFocus, home: tmp.home, driver: fake, dialog });
  } finally {
    if (saved === undefined) delete process.env.E2K_INSIGHTS; else process.env.E2K_INSIGHTS = saved;
  }
  cleanups.push(async () => { await kernel.stop(); chmodTree(tmp.home.root); tmp.cleanup(); });
  return { tmp, fake, dialog, kernel };
}

// 清理前把测试里改成只读的目录放开，rmSync 才删得掉。
function chmodTree(root: string): void {
  try { chmodSync(join(root, EVENTS_DIR), 0o700); } catch { /* 没有或不是目录 */ }
}

interface Ran { exit: number; out: string; err: string }

async function cli(env: NodeJS.ProcessEnv, args: string[]): Promise<Ran> {
  const out: string[] = []; const err: string[] = [];
  const io: Io = {
    out: (s) => { out.push(s); }, err: (s) => { err.push(s); }, env, selfCmd: 'e2k',
    stdin: { isTTY: true, readLine: async () => '', readAll: async () => { throw new E2kError('usage', 'no stdin in this test'); } },
    makeDriver: async () => new FakeDriver({ pages: PAGES }), managerName: async () => 'Aqua',
    onStopSignal: () => {}, exit: () => {},
  };
  const exit = await main(args, io);
  return { exit, out: out.join('\n'), err: err.join('\n') };
}

const PQ_BODY = JSON.stringify({ operationName: 'Q', variables: {}, extensions: { persistedQuery: { version: 1, sha256Hash: 'a'.repeat(64) } } });

interface Trace { exits: number[]; closeText: string; runDir: string; session: string }

// 一段会话：什么都往里放（URL、选择器、eval 源码、fill 值、页面文字、标题、会话名、结论文字），也有失败、没执行、被拦的写、用法错误、不符的断言。
async function script(r: Rig, env: NodeJS.ProcessEnv): Promise<Trace> {
  const exits: number[] = [];
  const run = async (args: string[]): Promise<Ran> => { const x = await cli(env, args); exits.push(x.exit); return x; };
  const opened = await run(['open', 'http://localhost:5173/', '--readonly', '--name', SESSION_NAME, '--json']);
  const info = JSON.parse(opened.out) as { session: string; runDir: string };
  const sid = info.session;
  const pageId = r.fake.openPages().at(-1)!;
  await r.fake.emitRequest({ id: 'w1', pageId, method: 'POST', url: `http://localhost:5173/api/items?t=${TOKENISH}`, body: '{"a":1}', contentType: 'application/json' });
  await r.fake.emitRequest({ id: 'w2', pageId, method: 'POST', url: 'http://localhost:5173/graphql', body: PQ_BODY, contentType: 'application/json' });
  await run(['step', sid, JSON.stringify([{ op: 'fill', target: '#field', value: FILL_VALUE }, { op: 'eval', js: EVAL_SRC }, { op: 'click', target: '#selector-marker' }])]);
  await run(['step', sid, JSON.stringify([{ op: 'click', target: '#gone' }, { op: 'click', target: '#field' }, { op: 'click', target: '#field' }, { op: 'click', target: '#field' }])]);
  await run(['step', sid, JSON.stringify([{ op: 'goto', url: 'http://localhost:5173/down' }, { op: 'text', target: '#field' }])]);
  await run(['step', sid, JSON.stringify([{ op: 'assert', kind: 'text', target: '#field', cmp: 'eq', expected: 'Nope' }])]);
  await run(['step', sid, `[{"op":"click","target":"#selector-marker","bogus":"${TOKENISH}"}]`]);   // 用法错误：消息里不该有任何东西进事件
  await run(['open', `http://localhost:5173/${TOKENISH}`, '--bogus-flag']);                          // 用法错误
  await run(['status']);
  const closed = await run(['close', sid, '--verdict', 'pass', '--because', WHY, '--findings', JSON.stringify([{ claim: CLAIM, basis: BASIS }]), '--not-done', JSON.stringify([NOT_DONE])]);
  await run(['close', sid, '--json']);   // 已经收尾：这一条报错，也是一次命令
  return { exits, closeText: closed.out, runDir: info.runDir, session: sid };
}

const eventsPath = (home: string): string => join(home, EVENTS_DIR, EVENTS_FILE);
const readLines = (home: string): string[] => readFileSync(eventsPath(home), 'utf8').split('\n').filter((l) => l !== '');

// 把一次运行里随机、随 home 变的部分抹掉，两次运行才能逐字比较。
function scrub(text: string, home: string): string {
  return text.replaceAll(home, '<home>').replace(/s-[0-9a-f]{6}/g, 's-<id>').replace(/\d{8}-\d{6}/g, '<ts>');
}

describe('the event file after a session full of content', () => {
  test('holds no url, host, selector, eval source, fill value, page text, title, session name or verdict text; every line passes the allow-list', async () => {
    const r = await rig();
    const t = await script(r, r.tmp.env);
    const raw = readFileSync(eventsPath(r.tmp.home.root), 'utf8');
    const lines = readLines(r.tmp.home.root);
    assert.ok(lines.length >= 8, 'events were written (the check below is not vacuous)');
    for (const bad of FORBIDDEN) assert.ok(!raw.toLowerCase().includes(bad.toLowerCase()), `${bad} found in the event file`);
    const events = lines.map((l) => parseEvent(l));
    assert.ok(events.every((e) => e !== null), 'every line passes the table again when read back');
    assert.deepEqual([...new Set(events.map((e) => e!.kind))].sort(), ['cmd', 'session']);
    for (const e of events) {
      const { v: _v, kind, t: _t, ...rest } = e!;
      for (const key of Object.keys(rest)) assert.ok(Object.hasOwn(EVENT_SPECS[kind], key), `${kind}.${key}`);
    }
    // 事件是真的：会话事件的计数和这一段会话对得上
    const session = events.find((e) => e!.kind === 'session')!;
    assert.equal(session.session, t.session); assert.equal(session.evals, 1); assert.equal(session.blocked_pq, 1); assert.equal(session.goto_failed, 1);
    // 命令事件：只有命令名、退出码、错误码、耗时、会话 id、用法错误的类别
    const cmds = events.filter((e) => e!.kind === 'cmd');
    assert.deepEqual(cmds.map((e) => e!.exit), t.exits.map((x) => x));
    assert.ok(cmds.some((e) => e!.usage_slug !== undefined && e!.exit === 2));
    // 事件目录里只有这一个文件
    assert.deepEqual(readdirSync(join(r.tmp.home.root, EVENTS_DIR)), [EVENTS_FILE]);
    // 对照：这些东西确实进了这场会话自己的记录，所以事件文件里没有它们不是因为它们根本没出现
    const result = readFileSync(join(t.runDir, 'result.json'), 'utf8');
    assert.ok(result.includes(CLAIM) && result.includes('selector-marker'));
    assert.deepEqual(r.dialog.requests, []);   // insights 不弹任何框
  });
});

describe('E2K_INSIGHTS=off', () => {
  test('nothing is written anywhere and no output carries advice; commands behave as before', async () => {
    const on = await rig();
    const onTrace = await script(on, on.tmp.env);
    const off = await rig({ kernelInsights: 'off' });
    const env = { ...off.tmp.env, E2K_INSIGHTS: 'off' };
    const offTrace = await script(off, env);
    assert.ok(!existsSync(join(off.tmp.home.root, EVENTS_DIR)), 'no events directory at all');
    assert.ok(!('insights' in JSON.parse(readFileSync(join(offTrace.runDir, 'result.json'), 'utf8'))));
    assert.ok(!readFileSync(join(offTrace.runDir, 'report.html'), 'utf8').includes('id="insights"'));
    assert.ok(!offTrace.closeText.includes('建议'));
    assert.ok('insights' in JSON.parse(readFileSync(join(onTrace.runDir, 'result.json'), 'utf8')));   // 对照：开着时有
    assert.match(onTrace.closeText, /建议：/);
    assert.deepEqual(offTrace.exits, onTrace.exits);
    // e2k insights 自己：说明已关闭，退出码 0，不分析
    const shown = await cli(env, ['insights']);
    assert.equal(shown.exit, 0); assert.match(shown.out, /已关闭/);
    const j = JSON.parse((await cli(env, ['insights', '--json'])).out) as { enabled: boolean; source: string; insights: unknown[] };
    assert.deepEqual([j.enabled, j.source, j.insights], [false, 'off', []]);
    assert.ok(!existsSync(join(off.tmp.home.root, EVENTS_DIR)), 'reading while off does not create anything either');
  });

  test('a kernel that has it on but a CLI that has it off: the CLI writes no command event and prints no advice; the kernel keeps to its own switch', async () => {
    const r = await rig();
    const env = { ...r.tmp.env, E2K_INSIGHTS: 'off' };
    const t = await script(r, env);
    assert.ok(!t.closeText.includes('建议'));
    const kinds = new Set(readLines(r.tmp.home.root).map((l) => parseEvent(l)!.kind));
    assert.deepEqual([...kinds], ['session']);
  });
});

describe('E2K_INSIGHTS=off, the other direction', () => {
  test('a kernel that has it off but a CLI that has it on: no session event, no advice, the CLI still records its own command events', async () => {
    const r = await rig({ kernelInsights: 'off' });
    const t = await script(r, r.tmp.env);
    assert.ok(!t.closeText.includes('建议'));
    assert.ok(!('insights' in JSON.parse(readFileSync(join(t.runDir, 'result.json'), 'utf8'))));
    const events = readLines(r.tmp.home.root).map((l) => parseEvent(l)!);
    assert.ok(events.length >= 8);
    assert.deepEqual([...new Set(events.map((e) => e.kind))], ['cmd']);
    assert.deepEqual(events.map((e) => e.exit), t.exits);
  });
});

describe('a write that fails never changes a command', () => {
  // 每种写不进去的办法，都对着同一段会话跑一遍，退出码和输出（抹掉 id 和路径之后）逐字等于正常写入的那次。
  const BREAKS: [string, (home: string) => void][] = [
    ['the insights directory is read-only', (home) => { mkdirSync(join(home, EVENTS_DIR), { mode: 0o700 }); chmodSync(join(home, EVENTS_DIR), 0o500); }],
    ['the insights path is a regular file', (home) => { writeFileSync(join(home, EVENTS_DIR), 'not a directory'); }],
    ['the insights directory is a symlink', (home) => { mkdirSync(join(home, 'elsewhere'), { mode: 0o700 }); symlinkSync(join(home, 'elsewhere'), join(home, EVENTS_DIR)); }],
    ['the events file is a symlink', (home) => { mkdirSync(join(home, EVENTS_DIR), { mode: 0o700 }); writeFileSync(join(home, 'target'), ''); symlinkSync(join(home, 'target'), eventsPath(home)); }],
    ['the events file is a directory', (home) => { mkdirSync(join(home, EVENTS_DIR), { mode: 0o700 }); mkdirSync(eventsPath(home), { mode: 0o700 }); }],
    ['the events file cannot be read', (home) => { mkdirSync(join(home, EVENTS_DIR), { mode: 0o700 }); writeFileSync(eventsPath(home), '', { mode: 0o000 }); }],
    ['the events file is read-only', (home) => { mkdirSync(join(home, EVENTS_DIR), { mode: 0o700 }); writeFileSync(eventsPath(home), '', { mode: 0o400 }); }],
  ];

  test('baseline: the same session with a writable events directory', async () => {
    const r = await rig();
    const t = await script(r, r.tmp.env);
    assert.deepEqual(t.exits, EXPECTED_EXITS);
  });

  for (const [what, breakIt] of BREAKS) {
    test(`${what}: same exit codes and same output, and the report is still written`, async (ctx) => {
      if (process.getuid?.() === 0) { ctx.skip('root is not stopped by permission bits'); return; }
      const base = await rig();
      const baseTrace = await script(base, base.tmp.env);
      const r = await rig({ before: (h) => { breakIt(h.root); } });
      const t = await script(r, r.tmp.env);
      assert.deepEqual(readEvents(r.tmp.home, new Date()), []);   // 写确实没成：没有任何事件落下来
      assert.deepEqual(t.exits, EXPECTED_EXITS);
      assert.deepEqual(t.exits, baseTrace.exits);
      assert.equal(scrub(t.closeText, r.tmp.home.root), scrub(baseTrace.closeText, base.tmp.home.root));
      assert.ok(existsSync(join(t.runDir, 'result.json')) && existsSync(join(t.runDir, 'report.html')));
      assert.ok('insights' in JSON.parse(readFileSync(join(t.runDir, 'result.json'), 'utf8')));   // 建议照样算出来、写进报告
      // 没有哪次写落到不该去的地方
      if (what === 'the insights directory is a symlink') assert.deepEqual(readdirSync(join(r.tmp.home.root, 'elsewhere')), []);
      if (what === 'the events file is a symlink') assert.equal(readFileSync(join(r.tmp.home.root, 'target'), 'utf8'), '');
      // 读和清也不报错、不改退出码
      for (const args of [['insights'], ['insights', '--json'], ['insights', '--last', '5'], ['insights', '--clear']]) assert.equal((await cli(r.tmp.env, args)).exit, 0, args.join(' '));
    });
  }

  test('a rule that throws is skipped: the session closes the same way, the report says there was no advice, the exit codes are the baseline', async () => {
    const saved = RULES.map((r) => r.when);
    cleanups.push(() => { RULES.forEach((r, i) => { (r as { when: unknown }).when = saved[i]; }); });
    const r = await rig();
    RULES.forEach((rule) => { (rule as { when: unknown }).when = () => { throw new Error('rule bug'); }; });
    const t = await script(r, r.tmp.env);
    RULES.forEach((rule, i) => { (rule as { when: unknown }).when = saved[i]; });
    assert.deepEqual(t.exits, EXPECTED_EXITS);
    assert.deepEqual(JSON.parse(readFileSync(join(t.runDir, 'result.json'), 'utf8')).insights, []);
    assert.ok(!t.closeText.includes('建议：') && /report\.html/.test(t.closeText));
  });

  test('with the kernel not running (22) and an unwritable events directory the exit code is still 22', async (ctx) => {
    if (process.getuid?.() === 0) { ctx.skip('root is not stopped by permission bits'); return; }
    const tmp = makeTmpHome();
    cleanups.push(() => { chmodTree(tmp.home.root); tmp.cleanup(); });
    mkdirSync(join(tmp.home.root, EVENTS_DIR), { mode: 0o700 }); chmodSync(join(tmp.home.root, EVENTS_DIR), 0o500);
    assert.equal((await cli(tmp.env, ['open', 'http://localhost:5173/'])).exit, 22);
    assert.equal((await cli(tmp.env, ['step', 's-a41f00', '[{"op":"snapshot"}]'])).exit, 22);
    assert.equal((await cli(tmp.env, ['bogus'])).exit, 2);
    assert.deepEqual(readdirSync(join(tmp.home.root, EVENTS_DIR)), []);
  });

  test('with a state directory that does not exist, no event creates it', async () => {
    const tmp = makeTmpHome();
    cleanups.push(() => { tmp.cleanup(); });
    const gone = join(tmp.home.root, 'not-created');
    const env = { ...tmp.env, E2K_HOME: gone };
    assert.equal((await cli(env, ['bogus'])).exit, 2);
    assert.ok(!existsSync(gone));
  });
});

// script() 里每条命令的退出码，按顺序：open、step×6（含 11、11、11、10、2 的用法错误）、open 用法错误、status、close、再 close。
const EXPECTED_EXITS = [0, 0, 11, 11, 10, 2, 2, 0, 10, 2];

describe('insights never feeds a decision', () => {
  test('the same session with insights on and off gives the same tallies, conflicts, blocked writes and modes, asks the same dialogs (none), and leaves rules.json and approvals.json alone', async () => {
    const rules = JSON.stringify({ version: 1, rules: [{ match: 'localhost', mode: 'readonly' }] });
    const seed = (home: Home): void => { writeFileSync(home.rulesFile, rules); approveRulesFile(home); };   // 规则已批准：会话不需要弹框
    const on = await rig({ before: seed });
    const off = await rig({ kernelInsights: 'off', before: seed });
    const rulesBefore = readFileSync(on.tmp.home.rulesFile, 'utf8');
    const hasApprovals = existsSync(on.tmp.home.approvalsFile);
    const approvalsBefore = hasApprovals ? readFileSync(on.tmp.home.approvalsFile, 'utf8') : null;
    const a = await script(on, on.tmp.env);
    const b = await script(off, { ...off.tmp.env, E2K_INSIGHTS: 'off' });
    await cli(on.tmp.env, ['insights']); await cli(on.tmp.env, ['insights', '--for', 'maintainer', '--json']); await cli(on.tmp.env, ['insights', '--clear']);
    const view = (dir: string): unknown => {
      const r = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as Record<string, unknown> & { modes: ({ at: string } & Record<string, unknown>)[]; writes: { blockedSummary: unknown; blocked: unknown[]; allowed: unknown[] } };
      return { tallies: r.tallies, consistency: r.consistency, conflicts: r.conflicts, blocked: r.blocked, modes: r.modes.map(({ at: _at, ...m }) => m), blockedSummary: r.writes.blockedSummary, nBlocked: r.writes.blocked.length, nAllowed: r.writes.allowed.length };
    };
    assert.deepEqual(view(a.runDir), view(b.runDir));
    assert.deepEqual(a.exits, b.exits);
    assert.deepEqual(on.dialog.requests, []); assert.deepEqual(off.dialog.requests, []);
    assert.equal(readFileSync(on.tmp.home.rulesFile, 'utf8'), rulesBefore);
    assert.equal(existsSync(on.tmp.home.approvalsFile), hasApprovals);
    if (approvalsBefore !== null) assert.equal(readFileSync(on.tmp.home.approvalsFile, 'utf8'), approvalsBefore);
  });
});
