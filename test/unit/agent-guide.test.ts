import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validateOps } from '../../src/shared/ops.ts';

// docs/agent-guide.md 是 agent 第一次读的短说明：要够短，里面的 JSON 示例要能解析。
const GUIDE = new URL('../../docs/agent-guide.md', import.meta.url);
const MAX_BYTES = 15000;

test('the agent guide is at most 15000 bytes', () => {
  const text = readFileSync(GUIDE, 'utf8');
  assert.ok(Buffer.byteLength(text, 'utf8') <= MAX_BYTES, `agent-guide.md 超过 ${MAX_BYTES} 字节`);
});

test('every json block in the agent guide parses', () => {
  const text = readFileSync(GUIDE, 'utf8');
  const blocks = [...text.matchAll(/```json\r?\n([\s\S]*?)```/g)];
  assert.ok(blocks.length > 0, '至少要有一个 json 示例');
  for (const [i, m] of blocks.entries()) {
    assert.doesNotThrow(() => { JSON.parse(m[1] ?? ''); }, `第 ${i + 1} 个 json 块不是合法 JSON`);
  }
});

// 示例要能真的用：形如 ops 的数组（每项都有 op 字段）必须过内核自己的 validateOps，字段名、枚举值写错就红。
test('every ops example in the agent guide passes validateOps', () => {
  const text = readFileSync(GUIDE, 'utf8');
  let checked = 0;
  for (const [i, m] of [...text.matchAll(/```json\r?\n([\s\S]*?)```/g)].entries()) {
    const v: unknown = JSON.parse(m[1] ?? '');
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'object' && x !== null && 'op' in x)) continue;
    assert.doesNotThrow(() => { validateOps(v); }, `第 ${i + 1} 个 json 块不是合法的 ops`);
    checked += 1;
  }
  assert.ok(checked > 0, '至少要有一个 ops 示例');
});

// 终审 I-4：待批期间只有新增或改严（只读、不允许）的 rules 条目立即生效；登出、登录主机、白名单、身份、组的改动都要等批准。文字不能说多。
test('the docs say that only new or tightened rules are in force before approval, not that every tightening is', () => {
  const guide = readFileSync(GUIDE, 'utf8');
  const reference = readFileSync(new URL('../../docs/reference.md', import.meta.url), 'utf8');
  assert.match(guide, /新增或改严（只读、不允许）的 `rules` 条目/);
  assert.match(guide, /登出、登录主机、白名单、身份、组/);
  assert.doesNotMatch(guide, /收紧已生效|收紧的部分已生效/);
  assert.doesNotMatch(guide, /新增或改成只读/);
  assert.match(reference, /only a new or tightened \(read-only, deny\) entry of `rules` is in force at once/);
  assert.doesNotMatch(reference, /a tightening one is in force at once/);
  assert.doesNotMatch(reference, /new or read-only/);
});

// M3：说明里要有这几样入口，agent 才找得到（不允许可以写成「不允许」或 deny）。
test('the agent guide mentions deny, save-case, run and mcp', () => {
  const guide = readFileSync(GUIDE, 'utf8');
  assert.match(guide, /不允许|deny/);
  assert.match(guide, /save-case/);
  assert.match(guide, /`run`|e2k\.js run /);
  assert.match(guide, /e2k\.js mcp|MCP/);
});

// T21：复测教给 agent 的几件事要写在说明里（每一条都对应内核已有的行为，见 reference.md）。
test('the agent guide covers what the retests taught', () => {
  const guide = readFileSync(GUIDE, 'utf8');
  for (const needle of [
    '--keep-going', 'keepGoing', 'waitUntil', 'persisted-query', 'persistedQueries', 'pendingApprovals', 'writes.blockedSummary',
    'writes.blocked[].body', '--no-snapshot', 'result <会话 id> --brief', '内核比这个 CLI 旧', '不代表通过', '`eval` 不是日常工具', '建议的 JSON 片段', 'MCP shell',
  ]) assert.ok(guide.includes(needle), `说明里缺少：${needle}`);
  assert.ok(Buffer.byteLength(guide, 'utf8') <= 14500, 'agent-guide.md 要留 500 字节给以后');
  // --record 的细节在 reference.md，说明里只留一句指路。
  assert.doesNotMatch(guide, /trace/);
});

// 文档只写代码里核得到的：这几句是评审时发现写得不准、改过的。
test('reference.md says exactly what the code does in the spots earlier reviews corrected', () => {
  const ref = readFileSync(new URL('../../docs/reference.md', import.meta.url), 'utf8');
  assert.doesNotMatch(ref, /names it as `放宽`/);
  assert.match(ref, /`~ 登录时选的<mode> <host> → <mode>（规则 <match>）`/);
  assert.match(ref, /a video-only one included/);
  assert.match(ref, /by the early check and the check at launch alike/);
  assert.match(ref, /for a top-level navigation that address is the navigation's target, not the page it left/);
  assert.doesNotMatch(ref, /operation `序号 n`/);
  assert.match(ref, /full path in the `open` and `close` results and only the directory name in the output of `e2k result`/);
  assert.match(ref, /the name of an unexpected key is echoed \(JSON-quoted, cut to 40 characters/);
});
