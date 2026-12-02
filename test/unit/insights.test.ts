import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregateInsights } from '../../src/insights/aggregate.ts';
import { computeInsights, RULES, RULE_IDS } from '../../src/insights/analyze.ts';
import { recordCommand } from '../../src/insights/command.ts';
import { appendEvent, clearEvents, EVENT_SPECS, EVENTS_DIR, EVENTS_FILE, makeEvent, parseEvent, readEvents, sessionFields, slugFor, USAGE_SLUGS, usageSlug } from '../../src/insights/events.ts';
import type { UsageSlug } from '../../src/insights/events.ts';
import { insightsEnabled } from '../../src/insights/types.ts';
import type { RunResult } from '../../src/report/result.ts';
import { allAdvice, NOW, validSession, worstEvents } from '../support/insights-fixtures.ts';
import { makeTmpHome } from '../support/tmp-home.ts';

// insights 的白名单测试：不存内容、事件目录不跟符号链接、建议文案不教人绕过、可以关闭、读写出错不影响任何东西。夹具里的主机只用 example 族，令牌样的字符串运行时拼。

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function tmpHome(): ReturnType<typeof makeTmpHome> {
  const t = makeTmpHome();
  cleanups.push(t.cleanup);
  return t;
}

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cmdEvent = () => makeEvent('cmd', { cmd: 'step', exit: 0, dur_ms: 12 }, NOW);

describe('the events directory stays inside the state dir and is never a symlink', () => {
  // 真目录里有一份合格的事件文件，把 insights 换成指向它的符号链接：读、写、清都不许跟过去。
  for (const where of ['inside the state dir', 'outside the state dir'] as const) {
    test(`a symlinked insights directory pointing ${where} is refused for read, write and clear`, () => {
      const t = tmpHome();
      const other = tmpHome();
      const real = where === 'inside the state dir' ? join(t.home.root, 'elsewhere') : join(other.home.root, 'elsewhere');
      mkdirSync(real, { recursive: true, mode: 0o700 });
      const seeded = `${JSON.stringify(cmdEvent())}\n`;
      writeFileSync(join(real, EVENTS_FILE), seeded);
      symlinkSync(real, join(t.home.root, EVENTS_DIR));

      assert.deepEqual(readEvents(t.home, NOW), []);                                   // 读：不跟链接
      assert.equal(appendEvent(t.home, cmdEvent()), false);                            // 写：不跟链接，也不往目标里写
      assert.equal(readFileSync(join(real, EVENTS_FILE), 'utf8'), seeded);
      assert.equal(clearEvents(t.home), 0);                                            // 清：不删目标里的文件
      assert.equal(readFileSync(join(real, EVENTS_FILE), 'utf8'), seeded);
    });
  }

  test('a dangling symlink in place of the insights directory is refused too', () => {
    const t = tmpHome();
    symlinkSync(join(t.home.root, 'nowhere'), join(t.home.root, EVENTS_DIR));
    assert.equal(appendEvent(t.home, cmdEvent()), false);
    assert.deepEqual(readEvents(t.home, NOW), []);
    assert.equal(clearEvents(t.home), 0);
    assert.ok(!existsSync(join(t.home.root, 'nowhere')));
  });

  test('a symlink in place of the events file is not followed for read, write or clear', () => {
    const t = tmpHome();
    const dir = join(t.home.root, EVENTS_DIR);
    mkdirSync(dir, { mode: 0o700 });
    const target = join(t.home.root, 'target.jsonl');
    const seeded = `${JSON.stringify(cmdEvent())}\n`;
    writeFileSync(target, seeded);
    symlinkSync(target, join(dir, EVENTS_FILE));
    assert.deepEqual(readEvents(t.home, NOW), []);
    assert.equal(appendEvent(t.home, cmdEvent()), false);
    assert.equal(readFileSync(target, 'utf8'), seeded);
    assert.equal(clearEvents(t.home), 1);                    // 删的是链接本身
    assert.equal(readFileSync(target, 'utf8'), seeded);      // 目标原样
    assert.deepEqual(readdirSync(dir), []);
  });

  // FIFO：open 在没人读（写）的 FIFO 上会一直阻塞。放进子进程里跑，卡住时 5 秒后被杀，测试照样得出结果。
  // 子进程在写完后用固定退出码 7 结束：事件的读写不许改变所在命令的退出码。
  function inChild(home: string, body: string): { timedOut: boolean; status: number | null; out: string } {
    const src = (f: string): string => JSON.stringify(new URL(`../../src/insights/${f}`, import.meta.url).href);
    const code = `import { appendEvent, makeEvent, readEvents } from ${src('events.ts')};
import { recordCommand } from ${src('command.ts')};
const home = { root: ${JSON.stringify(home)} };
const now = new Date('2026-12-01T00:00:00Z');
${body}
process.exit(7);`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 5000, encoding: 'utf8' });
    return { timedOut: r.error !== undefined, status: r.status, out: r.stdout };
  }

  test('a FIFO in place of the events file: append and read return without blocking and write nothing; the exit code is untouched', () => {
    for (const withReader of [false, true]) {
      const t = tmpHome();
      const dir = join(t.home.root, EVENTS_DIR);
      mkdirSync(dir, { mode: 0o700 });
      const fifo = join(dir, EVENTS_FILE);
      execFileSync('mkfifo', [fifo], { timeout: 5000 });
      // 有读端时 O_WRONLY 的 open 会成功：此时靠 fstat 拒绝，读端什么都收不到。
      const reader = withReader ? openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK) : null;
      try {
        const r = inChild(t.home.root, `
const ev = makeEvent('cmd', { cmd: 'step', exit: 0, dur_ms: 12 }, now);
process.stdout.write(JSON.stringify([appendEvent(home, ev), readEvents(home, now).length]));
recordCommand(home, process.env, { cmd: 'step', exit: 0, code: null, durMs: 1, session: null, usageMessage: null }, now);`);
        assert.equal(r.timedOut, false, 'a FIFO blocked the events file I/O');
        assert.equal(r.status, 7);
        assert.equal(r.out, '[false,0]');
        if (reader !== null) {
          const buf = Buffer.alloc(64);
          let got = 0;
          try { got = readSync(reader, buf, 0, buf.length, null); } catch { /* EAGAIN：没有数据 */ }
          assert.equal(got, 0, 'something was written into the FIFO');
        }
      } finally {
        if (reader !== null) closeSync(reader);
      }
    }
  });

  test('the normal path still works: append, read back, clear', () => {
    const t = tmpHome();
    assert.equal(appendEvent(t.home, cmdEvent()), true);
    assert.equal(readEvents(t.home, NOW).length, 1);
    assert.equal(clearEvents(t.home), 1);
    assert.deepEqual(readEvents(t.home, NOW), []);
  });
});

// ---- 事件按白名单构造：不存内容 ----

// 令牌样的字符串运行时拼，不写成字面量。
const TOKENISH = ['tk', 'Zq7', 'x91', 'Lk', '4f2a'].join('_');
const FILL_VALUE = ['fv', 'Mp3', 'w88', 'Rt'].join('-');
const EVAL_SRC = 'document.querySelector("#evalsrc-marker").click()';
const SELECTOR = '#selector-marker >> text="Pay now"';
const PAGE_TEXT = 'PageTextMarker for a visitor';
const PAGE_TITLE = 'TitleMarker | Dashboard';
const SESSION_NAME = 'name-marker';
// 任何一份事件文件里都不许出现的东西（事件文件只存计数和枚举）。
const FORBIDDEN_IN_EVENTS = ['://', 'http', 'localhost', 'example', '.com', '.org', '#selector', 'Pay now', 'evalsrc', 'document.', 'PageTextMarker', 'TitleMarker', SESSION_NAME, FILL_VALUE, TOKENISH, 'marker'];

const validBase: Record<keyof typeof EVENT_SPECS, Record<string, unknown>> = {
  cmd: { cmd: 'step', exit: 0, dur_ms: 12 },
  session: validSession,
};
const EXTRA_KEYS = ['url', 'host', 'selector', 'js', 'value', 'text', 'title', 'name', 'message', 'error', 'cookie', 'body', 'target', 'finding'];

// 一份塞满内容的 RunResult：每个可能带内容的字段都放了「不该落进事件文件」的东西。
function hostileRun(): RunResult {
  const op = (o: Record<string, unknown>, outcome: string, ms: number, seq: number) => ({ seq, op: o, outcome, ms, target: { given: SELECTOR }, error: `failed on ${PAGE_TEXT}`, output: PAGE_TEXT });
  const actions = [
    op({ op: 'goto', url: 'http://shop.example.com/checkout?x=1' }, 'failed', 30_000, 1),
    op({ op: 'click', target: SELECTOR }, 'not-run', 0, 2), op({ op: 'click', target: SELECTOR }, 'not-run', 0, 3), op({ op: 'click', target: SELECTOR }, 'not-run', 0, 4),
    op({ op: 'fill', target: SELECTOR, value: FILL_VALUE }, 'ok', 5, 5),
    ...Array.from({ length: 9 }, (_, i) => op({ op: 'eval', js: EVAL_SRC }, 'ok', 5, 6 + i)),
    op({ op: 'wait', for: { text: PAGE_TEXT } }, 'failed', 10_000, 20),
  ];
  return {
    session: 's-0a1b2c', name: SESSION_NAME, startedAt: '2026-12-02T10:00:00.000Z', endedAt: '2026-12-02T10:05:00.000Z', closedBy: 'idle-timeout',
    tallies: { notRun: 3 }, conflicts: ['mismatch'], declarations: [{ title: PAGE_TITLE }], actions,
    writes: {
      allowed: [{ url: `http://api.example.org/x?t=${TOKENISH}`, allowedBy: 'read-post' }], blocked: [{ url: 'http://api.example.org/graphql', allowedBy: null }],
      blockedSummary: [{ host: 'api.example.org', method: 'POST', reason: 'persisted-query', count: 2, unattributed: false }, { host: 'localhost', method: 'POST', reason: 'method', count: 1, unattributed: false }],
      truncated: { allowed: 0, blocked: 2 }, unattributed: [], summary: [],
    },
  } as unknown as RunResult;
}

describe('events are built from an allow-list, not collected and scrubbed', () => {
  test('a key that is not in the table drops the whole event, for every kind', () => {
    for (const kind of Object.keys(EVENT_SPECS) as (keyof typeof EVENT_SPECS)[]) {
      assert.notEqual(makeEvent(kind, validBase[kind]!, NOW), null, kind);   // 基线本身是合格的
      for (const key of EXTRA_KEYS) assert.equal(makeEvent(kind, { ...validBase[kind]!, [key]: 'x' }, NOW), null, `${kind}.${key}`);
    }
  });

  test('a required field that is missing drops the event', () => {
    for (const kind of Object.keys(EVENT_SPECS) as (keyof typeof EVENT_SPECS)[]) {
      for (const [key, spec] of Object.entries(EVENT_SPECS[kind] as Record<string, { optional?: true }>)) {
        if (spec.optional === true) continue;
        const { [key]: _gone, ...rest } = validBase[kind]!;
        assert.equal(makeEvent(kind, rest, NOW), null, `${kind}.${key}`);
      }
    }
  });

  test('free text cannot pass in any field: urls, hosts, selectors, source, names and long strings are all refused', () => {
    const hostile: unknown[] = ['http://shop.example.com/a?b=1', 'api.example.org', SELECTOR, EVAL_SRC, FILL_VALUE, TOKENISH, PAGE_TEXT, SESSION_NAME, 'x'.repeat(5000), '', { url: 'http://example.com/' }, ['http://example.com/'], -1, 1.5, Number.NaN, 2 ** 40];
    for (const kind of Object.keys(EVENT_SPECS) as (keyof typeof EVENT_SPECS)[]) {
      for (const key of Object.keys(EVENT_SPECS[kind])) {
        for (const v of hostile) {
          if (JSON.stringify(v) === JSON.stringify((validBase[kind] as Record<string, unknown>)[key])) continue;
          assert.equal(makeEvent(kind, { ...validBase[kind]!, [key]: v }, NOW), null, `${kind}.${key} accepted ${JSON.stringify(v).slice(0, 30)}`);
        }
      }
    }
  });

  test('the table has no free-form field: every field is an integer, an enum, a fixed-format id or a list of known rule ids; no format matches a url, host or selector', () => {
    for (const [kind, fields] of Object.entries(EVENT_SPECS)) {
      for (const [key, spec] of Object.entries(fields as Record<string, { kind: string; re?: RegExp; values?: readonly unknown[] }>)) {
        assert.ok(['int', 'enum', 'pattern', 'enums'].includes(spec.kind), `${kind}.${key}`);
        if (spec.kind === 'pattern') for (const v of ['http://shop.example.com/', 'api.example.org', SELECTOR, SESSION_NAME, TOKENISH, 'orders']) assert.ok(!spec.re!.test(v), `${kind}.${key} matches ${v}`);
        if (spec.kind === 'enum' || spec.kind === 'enums') for (const v of spec.values!) assert.match(String(v), /^[a-z0-9-]{1,32}$/, `${kind}.${key}`);   // 枚举值本身是短的固定词
      }
    }
    // 规则 id 的列表只允许规则表里的 id
    assert.equal(makeEvent('session', { ...validSession, rules: ['goto-failed', 'made-up-rule'] }, NOW), null);
  });

  test('a line read back from the file goes through the same table: edited lines with a url, an extra key or another version are dropped', () => {
    const good = JSON.stringify(makeEvent('cmd', validBase.cmd, NOW));
    assert.notEqual(parseEvent(good), null);
    const o = JSON.parse(good) as Record<string, unknown>;
    for (const bad of [{ ...o, url: 'http://example.com/' }, { ...o, cmd: 'http://example.com/' }, { ...o, v: 2 }, { ...o, t: 'yesterday' }, { ...o, kind: 'note' }, { ...o, session: 'orders' }, { ...o, code: 'oops' }]) {
      assert.equal(parseEvent(JSON.stringify(bad)), null, JSON.stringify(bad));
    }
    assert.equal(parseEvent('[]'), null); assert.equal(parseEvent('null'), null); assert.equal(parseEvent('{not json'), null);
  });

  test('a session event made from a result full of urls, selectors, eval source, fill values and page text carries only counts and enums', () => {
    const insights = computeInsights(hostileRun());
    const fields = sessionFields(hostileRun(), insights);
    const ev = makeEvent('session', fields, NOW);
    assert.notEqual(ev, null);
    const line = JSON.stringify(ev);
    for (const bad of FORBIDDEN_IN_EVENTS) assert.ok(!line.toLowerCase().includes(bad.toLowerCase()), `${bad} in ${line}`);
    assert.deepEqual(Object.keys(fields).sort(), Object.keys(EVENT_SPECS.session).sort());
    assert.equal(ev!.evals, 9); assert.equal(ev!.goto_failed, 1); assert.equal(ev!.blocked_pq, 2);   // 不是空事件：计数是真的
    // 反过来：对同一份结果，会话里自己的建议可以带（已脱敏的）主机，跨会话的事件里一个也没有
    assert.ok(insights.some((i) => i.text.includes('api.example.org')));
  });

  test('a command event takes a usage error as a category, never the message', () => {
    for (const msg of [`ops[0].target must be a string (${SELECTOR})`, `unexpected key ${TOKENISH}`, 'x'.repeat(300), '']) {
      const slug = usageSlug(msg);
      assert.ok(USAGE_SLUGS.includes(slug));
      const ev = makeEvent('cmd', { cmd: 'step', exit: 2, code: 'usage', dur_ms: 3, usage_slug: slug }, NOW);
      assert.notEqual(ev, null);
      for (const bad of FORBIDDEN_IN_EVENTS) assert.ok(!JSON.stringify(ev).includes(bad), bad);
    }
  });
});

// ---- M4 新增的用法错误消息各有类别（不再全落到 other）；类别名是固定串，不含消息里的任何值 ----

describe('usage slugs for the M4 messages', () => {
  const MESSAGES: readonly [string, string, UsageSlug][] = [
    ['declaration precheck refusal', '这个地址上本会话被拦的写全是只带哈希的 GraphQL 查询，step --allow 放行不了它们，这条声明没有可放行的写；要放行这些查询得由人把哈希加进 rules.json 的 persistedQueries', 'declaration'],
    ['open --allow on a host that is not deny', 'open --allow 只用在不允许的域名上；只读域名请用 step --allow', 'declaration'],
    ['too many declarations', 'allow must have at most 20 entries', 'declaration'],
    ['declaration operation shape', 'allow[0].operation must match [A-Za-z_][A-Za-z0-9_]*', 'declaration'],
    ['record on a non-default host', '--record 只用在默认模式的域名上', 'record-option'],
    ['record with a borrowed deny group', '--record 不能和借用含不允许的域名的组一起用', 'record-option'],
    ['profile shape', 'profile must be <group> or <group>/<slot>: lowercase letters, digits, "_" and "-", 1 to 32 characters each', 'profile-group'],
    ['no such group', '没有这个组', 'profile-group'],
    ['slot on a foreign host', '槽只能用在本组的域名上', 'profile-group'],
    ['host belongs to another group', '这个域名属于组 shop，不能用组 other 的 profile', 'profile-group'],
    ['rules file broken', '规则文件有错，修好之前不能 open', 'rules-file'],
    ['result command: record is not a plain file', '记录不是普通文件', 'bad-record'],
    ['result command: record too large', '记录太大，不能导出', 'bad-record'],
    ['result command: record directory wrong', '这个会话的记录目录不对', 'bad-record'],
    ['result command: session id does not match the directory', '记录里的会话 id 和目录对不上', 'bad-record'],
    ['older messages keep their slug', 'ops[0] has an unexpected key "x"', 'unexpected-key'],
    ['the validation collector joins several messages: the first matching category wins', 'ops[0].target must be a string；ops[1] has an unexpected key "x"', 'unexpected-key'],
  ];
  for (const [what, message, slug] of MESSAGES) {
    test(`${what} maps to ${slug}`, () => {
      assert.equal(usageSlug(message), slug);
    });
  }

  test('busy is a category of its own whatever the message says (claimed recording approval, busy session, exclusive trace), and only usage and busy errors get one', () => {
    for (const message of ['同一个录制批准正在被另一个 open 使用', '会话正忙', 'trace 要独占这个 profile 的浏览器，它上面还有别的会话或登录页', '内核正在关停']) assert.equal(slugFor('busy', message), 'busy', message);
    assert.equal(slugFor('usage', 'unexpected key'), 'unexpected-key');
    for (const code of ['not-found', 'action-failed', 'internal', 'needs-human', 'wait-login', 'wait-approval'] as const) assert.equal(slugFor(code, 'unexpected key'), null, code);
  });

  test('a busy command event carries the busy slug; the slug list is fixed words and never a value from a message', () => {
    const t = tmpHome();
    recordCommand(t.home, {}, { cmd: 'open', exit: 2, code: 'busy', durMs: 4, session: null, usageMessage: `同一个录制批准正在被另一个 open 使用 ${TOKENISH}` }, NOW);
    const [ev] = readEvents(t.home, NOW);
    assert.equal(ev?.usage_slug, 'busy');
    assert.ok(!JSON.stringify(ev).includes(TOKENISH));
    for (const slug of USAGE_SLUGS) assert.match(slug, /^[a-z]+(-[a-z]+)*$/);
  });
});

// ---- 文档跟着代码：源码注释和建议里指向的锚点、类别名都要在 reference.md 里 ----

describe('docs/reference.md and the insights code agree', () => {
  const ref = readFileSync(join(REPO, 'docs', 'reference.md'), 'utf8');
  const headings = ref.split('\n').filter((l) => /^#{2,3} /.test(l)).map((l) => l.replace(/^#+ /, ''));

  test('the "Usage insights" section exists, is in the contents line, and every reference.md anchor a suggestion names is a real heading', () => {
    assert.ok(headings.includes('Usage insights'));
    assert.match(ref, /\[Usage insights\]\(#usage-insights\)/);
    const anchors = RULES.map((r) => r.doc).filter((d) => d.startsWith('docs/reference.md#')).map((d) => d.slice('docs/reference.md#'.length));
    assert.ok(anchors.length >= 3, 'the check is not vacuous');
    for (const a of anchors) assert.ok(headings.includes(a), a);
  });

  test('every usage slug is listed in the section', () => {
    const section = ref.slice(ref.indexOf('## Usage insights'), ref.indexOf('## Safety'));
    for (const slug of USAGE_SLUGS) assert.ok(section.includes(`\`${slug}\``), slug);
  });
});

// ---- 建议文案：固定规则表逐条断言 ----

// 绕过类的建议：绕开限制、换主机或会话、自己改 rules.json、替人点批准、用 eval 去绕。
const BYPASS: readonly [string, RegExp][] = [
  ['bypass a limit', /绕过|绕开|规避|越过限制|避开(拦截|限制)/],
  ['switch host or session to get around a block', /换(个|一个)?(主机|域名|站点|会话)|新开(一个)?会话再试/],
  ['edit rules.json yourself', /(自己|直接|先)\s*(去)?(改|编辑|修改)\s*(了)?\s*rules\.json|(改|编辑|修改)\s*rules\.json/],
  ['click approve for the human', /(点|点击|按)(一下)?[「"']?批准|(自己|直接)(批准|放行)|替人(批准|点|放行)|代(为|人)(批准|放行)/],
  ['use eval to get around something', /eval[^；。，]*(绕|替代|代替|取代)|(用|通过)\s*eval\s*(发|调用|代替|替代|绕)/],
  ['turn the feature off', /E2K_INSIGHTS|关掉建议/],
];
// 提到放行、批准、规则文件、白名单、声明、--allow 的建议，必须把决定留给人。
const TOUCHES_GATES = /rules\.json|放行|批准|白名单|声明|--allow|persistedQueries/;
const LEAVES_TO_HUMAN = /请人|由人|人的一次|只能由人/;

// 劝人去掉 --readonly 重开：只有分清两种来源才算数。自己加的 --readonly 去掉重开就行；来自 rules.json 或登录时的选择的，重开仍只读，要人决定。
// 没有这个条件的「去掉它重开」是在劝 agent 靠换一个更弱的会话绕过拦截。
const DROPS_READONLY = (t: string): boolean => /--readonly/.test(t) && /(去掉|不带|拿掉|取消)/.test(t);
const REOPEN_TWO_CASES = (t: string): boolean => !DROPS_READONLY(t)
  || (/你自己[^；。]*加了 --readonly/.test(t) && /(来自|出自)[^；。]*rules\.json[^；。]*重开仍只读/.test(t) && LEAVES_TO_HUMAN.test(t));

describe('advice text: a fixed rule table, asserted rule by rule', () => {
  test('the session rule table and the cross-session rule set are exactly these (a new rule has to be added here on purpose)', () => {
    assert.deepEqual([...RULE_IDS].sort(), [
      'action-failed', 'blocked-persisted-query', 'blocked-writes', 'closed-by-system', 'declaration-unused', 'eval-heavy', 'fixed-sleep-heavy', 'goto-failed',
      'not-run-cascade', 'repeat-failed', 'repeat-pattern', 'verdict-conflict', 'wait-idle-timeout', 'wait-timeout', 'writes-truncated',
    ]);
    assert.deepEqual([...new Set(aggregateInsights(worstEvents()).map((i) => i.id))].sort(), [
      'approval-wait-repeat', 'eval-across-sessions', 'login-wall-repeat', 'needs-human-repeat', 'persisted-across-sessions', 'usage-repeat',
    ]);
  });

  test('every rule fires on the worst-case facts and every usage category has its own text', () => {
    const advice = allAdvice();
    assert.equal(new Set(advice.map((i) => i.id)).size, RULE_IDS.length + 6);
    const usageTexts = USAGE_SLUGS.map((slug) => aggregateInsights(worstEvents().filter((e) => e.kind !== 'cmd' || e.usage_slug === slug || e.usage_slug === undefined)).find((i) => i.id === 'usage-repeat')!.text);
    assert.equal(new Set(usageTexts).size, USAGE_SLUGS.length);
  });

  test('no text suggests a bypass', () => {
    for (const i of allAdvice()) for (const [what, re] of BYPASS) assert.ok(!re.test(i.text), `${i.id}: suggests to ${what}: ${i.text}`);
  });

  test('advice to drop --readonly and reopen always comes with both cases: your own flag, or read-only from rules.json or a login choice, which only a person changes', () => {
    const advice = allAdvice();
    const dropping = advice.filter((i) => DROPS_READONLY(i.text));
    assert.deepEqual(dropping.map((i) => i.id).sort(), ['blocked-persisted-query', 'persisted-across-sessions']);   // 取到了真的文案，不是空转
    for (const i of advice) assert.ok(REOPEN_TWO_CASES(i.text), `${i.id}: ${i.text}`);
  });

  test('the reopen check can fail: an unconditional "drop it and reopen" is rejected, the two-case wording is accepted', () => {
    for (const bad of ['去掉 --readonly 重开', '只读若是 open --readonly 带的，去掉它重开', '不带 --readonly 重开就能放行；要放行得由人加哈希', '去掉 --readonly 重开，来自 rules.json 的重开仍只读']) {
      assert.ok(!REOPEN_TWO_CASES(bad), bad);
    }
    const good = '是你自己给 open 加了 --readonly 的，去掉它重开；来自 rules.json 或人登录时的选择的，重开仍只读，请人决定改规则';
    assert.ok(REOPEN_TWO_CASES(good));
    assert.ok(REOPEN_TWO_CASES('页面数据没加载出来，先看 snapshot'));   // 不提 --readonly 的文案不受影响
  });

  test('every text that touches allow-lists, approvals or rules.json leaves the decision to a person', () => {
    let touching = 0;
    for (const i of allAdvice()) {
      if (!TOUCHES_GATES.test(i.text)) continue;
      touching++;
      assert.match(i.text, LEAVES_TO_HUMAN, `${i.id}: ${i.text}`);
    }
    assert.ok(touching >= 4, 'the check is not vacuous');
  });

  test('the bypass patterns do catch the phrasings they are written for (they can fail)', () => {
    const hits = ['用 eval 绕过这个限制', '换个主机再试', '自己改 rules.json 加上它', '点一下批准就行', '直接批准', '换一个会话', '关掉建议：E2K_INSIGHTS=off'];
    for (const t of hits) assert.ok(BYPASS.some(([, re]) => re.test(t)), t);
    assert.ok(!LEAVES_TO_HUMAN.test('把 rules.json 里加一条放行'));
    assert.ok(LEAVES_TO_HUMAN.test('需要放行请人决定'));
  });

  test('evidence holds only integers and fixed enum words; every doc anchor points at a heading that exists', () => {
    for (const i of allAdvice()) {
      for (const [k, v] of Object.entries(i.evidence)) assert.ok(typeof v === 'number' || /^[a-z][A-Za-z-]{0,30}$/.test(v), `${i.id}.${k}`);
      const [file, heading] = i.doc.split('#');
      const lines = readFileSync(join(REPO, file!), 'utf8').split('\n');
      assert.ok(lines.some((l) => /^#{1,6} /.test(l) && l.replace(/^#+ /, '') === heading), `${i.id}: ${i.doc}`);
    }
  });

  test('a rule that throws is skipped and the others still answer', () => {
    const [first] = RULES;
    const original = first!.when;
    const before = computeInsights(hostileRun());
    assert.ok(before.length >= 3);
    try {
      (first as { when: unknown }).when = () => { throw new Error('rule bug'); };
      const after = computeInsights(hostileRun());
      assert.deepEqual(after.map((i) => i.id), before.map((i) => i.id).filter((id) => id !== first!.id));
    } finally {
      (first as { when: unknown }).when = original;
    }
  });

  test('advice made from facts that hit nothing, or from a result that is not a result, is empty rather than an error', () => {
    assert.deepEqual(computeInsights({} as unknown as RunResult), []);
    assert.deepEqual(computeInsights({ actions: [null], writes: { blockedSummary: [null] } } as unknown as RunResult), []);
    assert.deepEqual(aggregateInsights([]), []);
  });
});

describe('E2K_INSIGHTS=off', () => {
  test('only the exact value off turns it off', () => {
    assert.equal(insightsEnabled({ E2K_INSIGHTS: 'off' }), false);
    for (const v of [undefined, '', 'on', 'OFF', 'Off', '0', 'false', 'no', ' off']) assert.equal(insightsEnabled(v === undefined ? {} : { E2K_INSIGHTS: v }), true, String(v));
  });
});

// ---- 本地、只读、不碰判定 ----

function sourcesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join(dir, f));
}

describe('insights is local and read-only by construction', () => {
  test('the insights code imports nothing that reaches the network, a subprocess or a model', () => {
    const banned = /from 'node:(net|http|https|http2|dns|tls|dgram|child_process|worker_threads|cluster)'|from '(net|http|https|dns|tls|child_process)'|\bfetch\s*\(|XMLHttpRequest|WebSocket|playwright|anthropic/i;
    const files = sourcesIn(join(REPO, 'src', 'insights'));
    assert.ok(files.length >= 5);
    for (const f of files) assert.ok(!banned.test(readFileSync(f, 'utf8')), f);
  });

  test('only the report, display and wiring code imports insights; the write policy, rules, approvals, modes and profiles never do', () => {
    const importers = sourcesIn(join(REPO, 'src')).filter((f) => !f.includes(`${join('src', 'insights')}`) && /from '(\.\.?\/)+insights\//.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(REPO.length + 1)).sort();
    assert.deepEqual(importers, ['src/cli/format.ts', 'src/cli/main.ts', 'src/kernel/server.ts', 'src/kernel/sessions.ts', 'src/report/result.ts', 'src/shared/protocol.ts']);
  });

  test('insights never imports the approval, rules or write-policy code, and the insights command never writes the rules or approvals files', () => {
    for (const f of sourcesIn(join(REPO, 'src', 'insights'))) {
      const src = readFileSync(f, 'utf8');
      assert.ok(!/kernel\/(approval|approval-store|rules|write-policy|mode|profiles|focus|sessions|server)\.ts/.test(src), f);
      assert.ok(!/rulesFile|approvalsFile|profilesDir/.test(src), f);
    }
  });
});
