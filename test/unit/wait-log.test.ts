import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WaitLogFolder } from '../../src/kernel/wait-log.ts';

function folder(live: () => string[]) {
  let t = 1_000;
  const f = new WaitLogFolder(() => t, live);
  return { f, tick: (ms = 1000) => { t += ms; } };
}

test('WaitLogFolder: one id logs the first poll and then one line per 30 seconds, with the number of polls since the last line', () => {
  const { f, tick } = folder(() => ['a-000001']);
  const out: (string | null)[] = [];
  for (let i = 0; i < 61; i++) { out.push(f.line('a-000001', 'open r wait-approval 1ms')); tick(); }
  assert.deepEqual(out.map((l, i) => [i, l]).filter(([, l]) => l !== null),
    [[0, 'open r wait-approval 1ms'], [30, 'open r wait-approval 1ms x30'], [60, 'open r wait-approval 1ms x30']]);
});

test('WaitLogFolder: two different waiting dialogs polled in turn fold each on its own', () => {
  const { f, tick } = folder(() => ['a-000001', 'a-000002']);
  const lines: string[] = [];
  for (let i = 0; i < 40; i++) {
    for (const id of ['a-000001', 'a-000002']) { const l = f.line(id, `open ${id} wait-approval 1ms`); if (l !== null) lines.push(l); }
    tick();
  }
  assert.deepEqual(lines, [
    'open a-000001 wait-approval 1ms', 'open a-000002 wait-approval 1ms',
    'open a-000001 wait-approval 1ms x30', 'open a-000002 wait-approval 1ms x30']);
});

test('WaitLogFolder: an id whose entry is gone and is issued again starts from a new first line, even inside the 30 seconds', () => {
  let live = ['a-000001'];
  const { f, tick } = folder(() => live);
  assert.notEqual(f.line('a-000001', 'x'), null);
  tick();
  assert.equal(f.line('a-000001', 'x'), null, 'folded while it is the same entry');
  live = ['a-000002'];   // 条目被删了；别的待批框写日志时顺手清掉它的折叠状态
  assert.notEqual(f.line('a-000002', 'y'), null);
  tick();
  live = ['a-000001', 'a-000002'];   // 同一个 id 重新发号
  assert.equal(f.line('a-000001', 'x'), 'x');
});
