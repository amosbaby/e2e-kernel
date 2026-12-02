import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { E2kError, ErrorCode } from '../../src/shared/errors.ts';
import { isSensitiveKey, redactDeep } from '../../src/shared/redact.ts';
import { ExitCode, KERNEL_SKIP_KEYS, MAX_LINE_BYTES, MAX_OPS_BYTES, PROTOCOL_FEATURES, PROTOCOL_VERSION, exitCodeFor, parseRequest, validateParams }
  from '../../src/shared/protocol.ts';
import type { Method } from '../../src/shared/protocol.ts';
import { runInsights } from '../../src/insights/command.ts';
import { allAdvice, NOW } from '../support/insights-fixtures.ts';
import { makeTmpHome } from '../support/tmp-home.ts';

const isUsage = (e: E2kError) => e.code === 'usage';
// 按方法名分派的调用方式（内核收到请求后就是这样调的），方便表驱动地测各个方法。
const validateAny = validateParams as (method: Method, p: unknown) => unknown;

test('constants', () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(MAX_LINE_BYTES, 1_048_576);
  assert.equal(MAX_OPS_BYTES, 1_000_000);
  assert.equal(PROTOCOL_FEATURES, 5);   // 每个给协议加请求键的改动 +1：noSnapshot 是第 5 个
});

test('exit codes', () => {
  assert.deepEqual(ExitCode, { OK: 0, INTERNAL: 1, USAGE: 2, MISMATCH: 10, ACTION_FAILED: 11, WAIT_LOGIN: 20, WAIT_APPROVAL: 21, NEEDS_HUMAN: 22 });
  const codes: ErrorCode[] = ['usage', 'not-found', 'busy', 'action-failed', 'internal', 'needs-human', 'wait-login', 'wait-approval'];
  assert.deepEqual(codes.map(exitCodeFor), [2, 2, 2, 11, 1, 22, 20, 21]);
});

test('skip keys are exactly the documented list, and no kernel field name is a sensitive key', () => {
  assert.deepEqual([...KERNEL_SKIP_KEYS].sort(),
    ['given', 'home', 'id', 'loginId', 'name', 'reportPath', 'resultPath', 'runDir', 'selector', 'session', 'shot', 'target']);
  const kernelFields = [...KERNEL_SKIP_KEYS, 'v', 'ok', 'result', 'error', 'code', 'message', 'next', 'method', 'params', 'url', 'title', 'mode', 'snapshot',
    'results', 'tallies', 'exit', 'index', 'op', 'outcome', 'output', 'actual', 'expected', 'consistency', 'sessions', 'idleSec', 'version', 'pid',
    'driver', 'capabilities', 'instance', 'actions', 'writes', 'allowed', 'blocked', 'unattributed', 'hosts', 'verdict', 'findings', 'notDone',
    'coverage', 'closedBy', 'start', 'stable', 'via', 'status', 'failed', 'body', 'pageUrl', 'decision', 'targetMode', 'resourceType', 'level', 'text', 'bodyOmitted', 'fromLoginForm', 'bodyUnreadable',
    'profiles', 'profile', 'borrowed', 'state', 'lastLogin', 'at', 'host', 'outputOmitted', 'jsHash', 'hints', 'seq', 'keepGoing', 'graphql', 'summary',
    'superseded', 'by', 'conflicts', 'failedOp', 'failedTarget', 'byOp', 'byTarget', 'byReadOnly', 'label', 'format', 'mask', 'fullPage', 'idle', 'touch', 'readonly', 'writesBlocked', 'notices', 'refusedSteps', 'headless', 'ranThrough', 'build', 'commit', 'builtAt', 'startedAt', 'features', 'bound', 'pendingApprovals', 'kind', 'ageSec', 'expiresInSec', 'gql', 'names', 'kinds', 'hashes8', 'varNames', 'ms', 'atMs', 'waitUntil', 'timeoutMs', 'opSeq', 'startMs', 'durationMs', 'pagePath', 'vars', 'urlContains', 'sinceSeq', 'limit', 'noSnapshot',
    'insights', 'audience', 'impact', 'evidence', 'doc',
    // insights 的 evidence 里的键（只放整数和固定枚举）和 e2k insights 的输出字段
    'persisted', 'declarations', 'groups', 'count', 'failedMs', 'notRun', 'period', 'reps', 'eval', 'executed', 'percent', 'sleepSec', 'truncated', 'reasons', 'slug', 'evals', 'ops',
    'enabled', 'source', 'events', 'cleared'];
  for (const k of kernelFields) assert.ok(!isSensitiveKey(k), k);
  // insights 真的会输出的字段名（建议本身、evidence 里的键、e2k insights 的结果）一个不漏地都在清单里，并且带着值走完内核的脱敏
  const advice = allAdvice();
  const used = new Set<string>();
  for (const i of advice) { for (const k of Object.keys(i)) used.add(k); for (const k of Object.keys(i.evidence)) used.add(k); }
  const tmp = makeTmpHome();
  try {
    for (const k of Object.keys(runInsights(tmp.home, {}, {}, NOW))) used.add(k);
  } finally {
    tmp.cleanup();
  }
  assert.ok(used.has('evidence') && used.has('period') && used.has('enabled'));   // 取到了真的字段名
  for (const k of used) assert.ok(kernelFields.includes(k), `${k} is not in kernelFields`);
  for (const i of advice) assert.deepEqual(redactDeep({ insights: [i] }, { skipKeys: KERNEL_SKIP_KEYS }), { insights: [i] }, i.id);
});

test('host names are not skipped: they go through normal redaction', () => {
  const longLabel = 'Ab1'.repeat(14);
  const out = redactDeep({ host: `${longLabel}.example.com` }, { skipKeys: KERNEL_SKIP_KEYS });
  assert.equal(out.host, '[REDACTED].example.com');
});

test('kernel paths and session names survive redaction under the skip keys', () => {
  const segment = 'Ab1'.repeat(14);
  const dir = `/state/runs/${segment}/20261126-010203-s-a41f00`;
  const result = { session: 's-a41f00', name: 'orders', runDir: dir, reportPath: `${dir}/report.html`,
    resultPath: `${dir}/result.json`, results: [{ index: 0, op: 'screenshot', outcome: 'ok', shot: `${dir}/shots/01.jpg` }] };
  assert.deepEqual(redactDeep(result, { skipKeys: KERNEL_SKIP_KEYS }), result);
});

test('parseRequest', () => {
  assert.equal(parseRequest('{"v":1,"id":"a1","method":"status","params":{}}').method, 'status');
  for (const bad of ['not json', '{"v":2,"id":"a1","method":"status","params":{}}',
    '{"v":1,"id":"a1","method":"approve","params":{}}', '{"v":1,"id":"a1","method":"status","params":{},"x":1}',
    `{"v":1,"id":"${'a'.repeat(65)}","method":"status","params":{}}`])
    assert.throws(() => parseRequest(bad), (e: E2kError) => e.code === 'usage');
});

test('parseRequest rejects other malformed lines', () => {
  for (const bad of ['null', '[]', '"x"', '{"v":"1","id":"a1","method":"status","params":{}}',
    '{"v":1,"id":"a 1","method":"status","params":{}}', '{"v":1,"id":"","method":"status","params":{}}',
    '{"v":1,"method":"status","params":{}}', `{"v":1,"id":"a1","method":"status","params":{"p":"${'x'.repeat(MAX_LINE_BYTES)}"}}`])
    assert.throws(() => parseRequest(bad), isUsage, bad.slice(0, 80));
  const req = parseRequest('{"v":1,"id":"A-9","method":"login.end","params":{"loginId":"l-00ff00"}}');
  assert.deepEqual(req, { v: 1, id: 'A-9', method: 'login.end', params: { loginId: 'l-00ff00' } });
});

test('validateParams', () => {
  assert.deepEqual(validateParams('open', { url: 'http://localhost:5173/', viewport: { width: 1280, height: 800 }, name: 'orders' }),
    { url: 'http://localhost:5173/', viewport: { width: 1280, height: 800 }, name: 'orders' });
  for (const bad of [{ url: 'http://localhost/', name: '../x' }, { url: 'http://localhost/', name: 'A B' },
    { url: 'http://localhost/', bogus: 1 }, { url: 'ftp://localhost/' }])
    assert.throws(() => validateParams('open', bad));
  assert.throws(() => validateParams('step', { session: 'x', ops: [{ op: 'snapshot' }] }));
  assert.throws(() => validateParams('close', { session: 's-a41f00', verdict: { value: 'undetermined' } }), /because/);
  assert.ok(validateParams('close', { session: 's-a41f00', verdict: { value: 'pass' } }));
});

test('validateParams for the remaining methods', () => {
  assert.deepEqual(validateParams('status', {}), {});
  assert.deepEqual(validateParams('open', { url: 'http://localhost/' }), { url: 'http://localhost/' });
  assert.deepEqual(validateParams('step', { session: 's-a41f00', ops: [{ op: 'snapshot' }] }),
    { session: 's-a41f00', ops: [{ op: 'snapshot' }] });
  const close = { session: 's-a41f00', verdict: { value: 'undetermined', because: 'page did not load' },
    findings: [{ claim: 'a', basis: 'b' }], notDone: ['c'] };
  assert.deepEqual(validateParams('close', close), close);
  assert.deepEqual(validateParams('login.begin', { url: 'https://example.com/login' }), { url: 'https://example.com/login' });
  assert.deepEqual(validateParams('login.end', { loginId: 'l-a41f00' }), { loginId: 'l-a41f00' });
});

test('step takes an optional boolean keepGoing and nothing else new', () => {
  assert.deepEqual(validateParams('step', { session: 's-a41f00', ops: [{ op: 'snapshot' }], keepGoing: true }),
    { session: 's-a41f00', ops: [{ op: 'snapshot' }], keepGoing: true });
  assert.deepEqual(validateParams('step', { session: 's-a41f00', ops: [{ op: 'snapshot' }], keepGoing: false }), { session: 's-a41f00', ops: [{ op: 'snapshot' }], keepGoing: false });
  for (const bad of [{ keepGoing: 'yes' }, { keepGoing: 1 }, { keepGoing: null }, { keepGoing_: true }, { keep_going: true }])
    assert.throws(() => validateParams('step', { session: 's-a41f00', ops: [{ op: 'snapshot' }], ...bad }), isUsage, JSON.stringify(bad));
});

test('step takes an optional allow list: at most 12 { method, url, operation? } items, write methods only, types and lengths checked', () => {
  const base = { session: 's-a41f00', ops: [{ op: 'snapshot' }] };
  const one = { method: 'POST', url: 'http://api.example.com/x', operation: 'Save' };
  const two = { method: 'DELETE', url: 'http://api.example.com/y' };
  assert.deepEqual(validateParams('step', { ...base, allow: [one, two] }), { ...base, allow: [one, two] });
  assert.deepEqual(validateParams('step', { ...base, allow: [] }), { ...base, allow: [] });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.doesNotThrow(() => validateParams('step', { ...base, allow: [{ method, url: 'http://api.example.com/x' }] }));
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ method: 'POST', url: `http://api.example.com/${i}` }));
  assert.equal(validateParams('step', { ...base, allow: many(12) }).allow?.length, 12);
  const bad: unknown[] = [
    many(13), 'x', null, {}, [null], [[]], ['POST http://api.example.com/x'],
    [{ method: 'GET', url: 'http://api.example.com/x' }], [{ method: 'HEAD', url: 'http://api.example.com/x' }], [{ method: 'post', url: 'http://api.example.com/x' }],
    [{ url: 'http://api.example.com/x' }], [{ method: 'POST' }], [{ method: 1, url: 'http://api.example.com/x' }], [{ method: 'POST', url: 5 }], [{ method: 'POST', url: '' }],
    [{ method: 'POST', url: `http://api.example.com/${'a'.repeat(2048)}` }],
    [{ method: 'POST', url: 'http://api.example.com/x', operation: 5 }], [{ method: 'POST', url: 'http://api.example.com/x', operation: '' }],
    [{ method: 'POST', url: 'http://api.example.com/x', operation: 'A'.repeat(101) }], [{ method: 'POST', url: 'http://api.example.com/x', extra: 1 }],
  ];
  for (const allow of bad) assert.throws(() => validateParams('step', { ...base, allow }), isUsage, JSON.stringify(allow)?.slice(0, 60));
  // 查询串、operation 的写法是内核里的规范化管：协议层只收类型和长度
  assert.doesNotThrow(() => validateParams('step', { ...base, allow: [{ method: 'POST', url: 'http://api.example.com/x?y=1', operation: 'not valid' }] }));
});

test('open.allow is checked like step.allow: at most 12 { method, url, operation? } items, write methods only, no extra keys', () => {
  const base = { url: 'http://127.0.0.1:5173/' };
  const one = { method: 'POST', url: 'http://api.example.com/x', operation: 'Save' };
  const two = { method: 'DELETE', url: 'http://api.example.com/y' };
  assert.deepEqual(validateParams('open', { ...base, allow: [one, two] }), { ...base, allow: [one, two] });
  assert.deepEqual(validateParams('open', { ...base, allow: [] }), { ...base, allow: [] });
  assert.deepEqual(validateParams('open', base), base);
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ method: 'POST', url: `http://api.example.com/${i}` }));
  assert.equal(validateParams('open', { ...base, allow: many(12) }).allow?.length, 12);
  const bad: unknown[] = [
    many(13), 'x', null, {}, [null], [[]], [{ method: 'GET', url: 'http://api.example.com/x' }], [{ url: 'http://api.example.com/x' }], [{ method: 'POST' }],
    [{ method: 'POST', url: '' }], [{ method: 'POST', url: `http://api.example.com/${'a'.repeat(2048)}` }],
    [{ method: 'POST', url: 'http://api.example.com/x', operation: '' }], [{ method: 'POST', url: 'http://api.example.com/x', extra: 1 }],
  ];
  for (const allow of bad) assert.throws(() => validateParams('open', { ...base, allow }), isUsage, JSON.stringify(allow)?.slice(0, 60));
  assert.throws(() => validateParams('open', { ...base, alow: [] }), isUsage);
});

test('close takes superseded pairs and a verdict per finding', () => {
  const close = { session: 's-a41f00', verdict: { value: 'pass' }, superseded: [{ failed: 1, by: 3 }, { failed: 2, by: 4 }],
    findings: [{ claim: 'a', basis: 'b', verdict: 'fail' }, { claim: 'c', basis: 'd' }] };
  assert.deepEqual(validateParams('close', close), close);
  assert.deepEqual(validateParams('close', { session: 's-a41f00', superseded: [] }), { session: 's-a41f00', superseded: [] });
  assert.equal(validateParams('close', { session: 's-a41f00', superseded: Array.from({ length: 50 }, (_, i) => ({ failed: i + 1, by: i + 100 })) }).superseded?.length, 50);
  for (const v of ['pass', 'fail', 'exists', 'absent', 'undetermined'])
    assert.ok(validateParams('close', { session: 's-a41f00', findings: [{ claim: 'a', basis: 'b', verdict: v }] }));
});

test('close rejects malformed superseded and finding verdicts with usage', () => {
  const sess = 's-a41f00';
  const bad: unknown[] = [
    { superseded: Array.from({ length: 51 }, (_, i) => ({ failed: i + 1, by: i + 100 })) },
    { superseded: { failed: 1, by: 2 } }, { superseded: [1] }, { superseded: [null] }, { superseded: [{ failed: 1 }] }, { superseded: [{ by: 2 }] },
    { superseded: [{ failed: 3, by: 3 }] }, { superseded: [{ failed: 4, by: 3 }] },        // failed < by
    { superseded: [{ failed: 0, by: 3 }] }, { superseded: [{ failed: 1, by: 0 }] }, { superseded: [{ failed: -1, by: 3 }] },
    { superseded: [{ failed: 1.5, by: 3 }] }, { superseded: [{ failed: '1', by: 3 }] }, { superseded: [{ failed: 1, by: Number.MAX_SAFE_INTEGER + 1 }] },
    { superseded: [{ failed: 1, by: 3, why: 'x' }] },
    { findings: [{ claim: 'a', basis: 'b', verdict: 'maybe' }] }, { findings: [{ claim: 'a', basis: 'b', verdict: 1 }] },
    { findings: [{ claim: 'a', basis: 'b', verdict: { value: 'pass' } }] },
  ];
  for (const b of bad) assert.throws(() => validateParams('close', { session: sess, ...(b as object) }), isUsage, JSON.stringify(b).slice(0, 80));
  assert.ok(validateParams('close', { session: sess, superseded: [{ failed: 1, by: Number.MAX_SAFE_INTEGER }] }));
});

test('open takes touch as a boolean and nothing else', () => {
  assert.deepEqual(validateParams('open', { url: 'http://localhost/', touch: true }), { url: 'http://localhost/', touch: true });
  assert.deepEqual(validateParams('open', { url: 'http://localhost/', touch: false }), { url: 'http://localhost/', touch: false });
  for (const touch of ['yes', 1, null, {}, []]) assert.throws(() => validateParams('open', { url: 'http://localhost/', touch }), isUsage, String(touch));
});

test('open takes noSnapshot as a boolean and nothing else', () => {
  assert.deepEqual(validateParams('open', { url: 'http://localhost/', noSnapshot: true }), { url: 'http://localhost/', noSnapshot: true });
  assert.deepEqual(validateParams('open', { url: 'http://localhost/', noSnapshot: false }), { url: 'http://localhost/', noSnapshot: false });
  assert.deepEqual(validateParams('open', { url: 'http://localhost/' }), { url: 'http://localhost/' });   // 老 CLI 不带这个键
  for (const noSnapshot of ['yes', 1, null, {}, []]) assert.throws(() => validateParams('open', { url: 'http://localhost/', noSnapshot }), isUsage, String(noSnapshot));
});

test('open takes readonly as a boolean and nothing else', () => {
  assert.deepEqual(validateParams('open', { url: 'http://localhost/', readonly: true }), { url: 'http://localhost/', readonly: true });
  assert.deepEqual(validateParams('open', { url: 'http://localhost/', readonly: false }), { url: 'http://localhost/', readonly: false });
  for (const readonly of ['yes', 1, null, {}, []]) assert.throws(() => validateParams('open', { url: 'http://localhost/', readonly }), isUsage, String(readonly));
});

test('open and login.begin take profile as a string of 1 to 65 characters and nothing else; its shape is checked in the kernel', () => {
  const longest = 'a'.repeat(32) + '/' + 'b'.repeat(32);
  assert.equal(longest.length, 65);
  for (const profile of ['a', 'a/t1', longest, 'Not A Profile', '../x']) {   // 写法对不对由内核查，这里只看类型和长度
    assert.deepEqual(validateParams('open', { url: 'http://localhost/', profile }), { url: 'http://localhost/', profile });
    assert.deepEqual(validateParams('login.begin', { url: 'http://localhost/', profile }), { url: 'http://localhost/', profile });
  }
  assert.deepEqual(validateParams('login.begin', { url: 'http://localhost/' }), { url: 'http://localhost/' });
  for (const profile of ['', 'a'.repeat(66), 1, null, true, {}, ['a']]) {
    assert.throws(() => validateParams('open', { url: 'http://localhost/', profile }), isUsage, `open ${JSON.stringify(profile)?.slice(0, 20)}`);
    assert.throws(() => validateParams('login.begin', { url: 'http://localhost/', profile }), isUsage, `login.begin ${JSON.stringify(profile)?.slice(0, 20)}`);
  }
  assert.throws(() => validateParams('login.begin', { url: 'http://localhost/', slot: 't1' }), isUsage);
});

test('validateParams rejects bad parameters with usage', () => {
  const cases: [Method, unknown][] = [
    ['status', { x: 1 }], ['status', null], ['status', undefined],
    ['open', { url: 'http://localhost/', name: 'a'.repeat(41) }], ['open', { url: 'http://localhost/', name: '-a' }],
    ['open', { url: 'http://localhost/', viewport: { width: 319, height: 800 } }],
    ['open', { url: 'http://localhost/', viewport: { width: 1280, height: 2161 } }],
    ['step', { session: 's-a41f00' }], ['step', { session: 's-A41F00', ops: [{ op: 'snapshot' }] }],
    ['step', { session: 's-a41f00', ops: [{ op: 'approve' }] }], ['step', { session: 's-a41f00', ops: [{ op: 'snapshot' }], x: 1 }],
    ['close', { session: 's-a41f00', verdict: { value: 'ok' } }],
    ['close', { session: 's-a41f00', verdict: { value: 'pass', because: 'x'.repeat(1001) } }],
    ['close', { session: 's-a41f00', verdict: { value: 'undetermined', because: '' } }],
    ['close', { session: 's-a41f00', findings: Array(21).fill({ claim: 'a', basis: 'b' }) }],
    ['close', { session: 's-a41f00', findings: [{ claim: '', basis: 'b' }] }],
    ['close', { session: 's-a41f00', findings: [{ claim: 'a', basis: 'x'.repeat(501) }] }],
    ['close', { session: 's-a41f00', findings: { claim: 'a', basis: 'b' } }],
    ['close', { session: 's-a41f00', notDone: Array(21).fill('a') }], ['close', { session: 's-a41f00', notDone: [''] }],
    ['close', { session: 's-a41f00', notDone: [1] }],
    ['login.begin', { url: 'javascript:alert(1)' }], ['login.begin', {}],
    ['login.end', { loginId: 'l-a41f0' }], ['login.end', { loginId: 's-a41f00' }],
  ];
  for (const [method, p] of cases) assert.throws(() => validateAny(method, p), isUsage, `${method} ${JSON.stringify(p)?.slice(0, 80)}`);
});

test('validateParams rejects unknown keys inside nested objects', () => {
  const cases: [Method, unknown][] = [
    ['open', { url: 'http://localhost/', viewport: { width: 1280, height: 800, depth: 1 } }],
    ['close', { session: 's-a41f00', verdict: { value: 'pass', score: 1 } }],
    ['close', { session: 's-a41f00', findings: [{ claim: 'a', basis: 'b', extra: 1 }] }],
    ['step', { session: 's-a41f00', ops: [{ op: 'wait', for: { ms: 1, extra: 1 } }] }],
  ];
  for (const [method, p] of cases) assert.throws(() => validateAny(method, p), isUsage, method);
});
