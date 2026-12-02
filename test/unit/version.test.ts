import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kernelVersion, readBuildInfo } from '../../src/shared/version.ts';

test('kernelVersion reads package.json', () => {
  assert.equal(kernelVersion(), '0.1.0');
});

// ---- readBuildInfo（R17）：不走 shell，直接读 .git 里的小文件 ----

const SHA = '0123456789abcdef0123456789abcdef01234567';
const SHA2 = 'fedcba9876543210fedcba9876543210fedcba98';

function scratch(): { dir: string; cleanup(): void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'e2k-build-')));
  return { dir, cleanup: () => { rmSync(dir, { recursive: true, force: true }); } };
}
function put(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}
const COMMIT = (sha: string): string => sha.slice(0, 12);

test('readBuildInfo: HEAD is a ref to a loose ref file -> the first 12 hex digits', () => {
  const s = scratch();
  try {
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
    put(join(s.dir, '.git/refs/heads/x'), `${SHA}\n`);
    assert.equal(readBuildInfo(s.dir).commit, COMMIT(SHA));
  } finally { s.cleanup(); }
});

test('readBuildInfo: a ref that only exists in packed-refs is found there', () => {
  const s = scratch();
  try {
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
    put(join(s.dir, '.git/packed-refs'), `# pack-refs with: peeled fully-peeled sorted\n${SHA2} refs/heads/other\n${SHA} refs/heads/x\n^${SHA2}\n`);
    assert.equal(readBuildInfo(s.dir).commit, COMMIT(SHA));
  } finally { s.cleanup(); }
});

test('readBuildInfo: a loose ref wins over packed-refs', () => {
  const s = scratch();
  try {
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
    put(join(s.dir, '.git/refs/heads/x'), `${SHA2}\n`);
    put(join(s.dir, '.git/packed-refs'), `${SHA} refs/heads/x\n`);
    assert.equal(readBuildInfo(s.dir).commit, COMMIT(SHA2));
  } finally { s.cleanup(); }
});

test('readBuildInfo: detached HEAD is the commit itself', () => {
  const s = scratch();
  try {
    put(join(s.dir, '.git/HEAD'), `${SHA}\n`);
    assert.equal(readBuildInfo(s.dir).commit, COMMIT(SHA));
  } finally { s.cleanup(); }
});

// 工作树：.git 是文件，gitdir 是另一个目录，里面有自己的 HEAD 和相对的 commondir，ref 在 commondir 里。
function linkedWorktree(root: string): { repo: string; gitdir: string; common: string } {
  const repo = join(root, 'wt');
  const common = join(root, 'main/.git');
  const gitdir = join(common, 'worktrees/wt');
  mkdirSync(repo, { recursive: true });
  put(join(repo, '.git'), `gitdir: ${gitdir}\n`);
  put(join(gitdir, 'commondir'), '../..\n');
  return { repo, gitdir, common };
}

test('readBuildInfo: a .git file pointing at a gitdir whose commondir holds the ref', () => {
  const s = scratch();
  try {
    const w = linkedWorktree(s.dir);
    put(join(w.gitdir, 'HEAD'), 'ref: refs/heads/feat/y\n');
    put(join(w.common, 'refs/heads/feat/y'), `${SHA}\n`);
    assert.equal(readBuildInfo(w.repo).commit, COMMIT(SHA));
  } finally { s.cleanup(); }
});

test('readBuildInfo: a linked worktree reads packed-refs from the commondir, and a detached worktree HEAD', () => {
  const s = scratch();
  try {
    const w = linkedWorktree(s.dir);
    put(join(w.gitdir, 'HEAD'), 'ref: refs/heads/y\n');
    put(join(w.common, 'packed-refs'), `${SHA} refs/heads/y\n`);
    assert.equal(readBuildInfo(w.repo).commit, COMMIT(SHA));
    put(join(w.gitdir, 'HEAD'), `${SHA2}\n`);
    assert.equal(readBuildInfo(w.repo).commit, COMMIT(SHA2));
  } finally { s.cleanup(); }
});

test('readBuildInfo: a relative gitdir in the .git file is resolved against the repo root', () => {
  const s = scratch();
  try {
    const repo = join(s.dir, 'r');
    put(join(repo, '.git'), 'gitdir: ../elsewhere\n');
    put(join(s.dir, 'elsewhere/HEAD'), `${SHA}\n`);
    assert.equal(readBuildInfo(repo).commit, COMMIT(SHA));
  } finally { s.cleanup(); }
});

test('readBuildInfo: a ref with a .. segment, or one whose file lies outside the commondir, is null', () => {
  const s = scratch();
  try {
    put(join(s.dir, '.git/HEAD'), 'ref: refs/../../x\n');
    put(join(s.dir, 'x'), `${SHA}\n`);
    assert.equal(readBuildInfo(s.dir).commit, null);
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/../../../x\n');
    assert.equal(readBuildInfo(s.dir).commit, null);
    // 落在 commondir 之内的 .. 也不收（规则是 ref 名里不许有 .. 段，不是只看落点）。
    put(join(s.dir, '.git/refs/other'), `${SHA}\n`);
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/../other\n');
    assert.equal(readBuildInfo(s.dir).commit, null);
    // ref 名本身干净，但 refs/heads 是指向 commondir 外的符号链接。
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
    put(join(s.dir, 'outside/x'), `${SHA}\n`);
    mkdirSync(join(s.dir, '.git/refs'), { recursive: true });
    symlinkSync(join(s.dir, 'outside'), join(s.dir, '.git/refs/heads'));
    assert.equal(readBuildInfo(s.dir).commit, null);
  } finally { s.cleanup(); }
});

test('readBuildInfo: a ref outside refs/, with odd characters, or a symlinked ref file is null', () => {
  const s = scratch();
  try {
    put(join(s.dir, 'x'), `${SHA}\n`);
    put(join(s.dir, '.git/other'), `${SHA}\n`);
    for (const head of ['ref: other', 'ref: refs/heads/a b', 'ref: refs/heads/a;b', 'ref: /refs/heads/x']) {
      put(join(s.dir, '.git/HEAD'), `${head}\n`);
      assert.equal(readBuildInfo(s.dir).commit, null, head);
    }
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
    mkdirSync(join(s.dir, '.git/refs/heads'), { recursive: true });
    symlinkSync(join(s.dir, 'x'), join(s.dir, '.git/refs/heads/x'));
    assert.equal(readBuildInfo(s.dir).commit, null);
    // 链接指向 commondir 里面的另一个 ref 文件也不跟。
    rmSync(join(s.dir, '.git/refs/heads/x'));
    put(join(s.dir, '.git/refs/heads/real'), `${SHA}\n`);
    symlinkSync(join(s.dir, '.git/refs/heads/real'), join(s.dir, '.git/refs/heads/x'));
    assert.equal(readBuildInfo(s.dir).commit, null);
  } finally { s.cleanup(); }
});

test('readBuildInfo: no .git, a symlinked .git, a malformed .git file, a bad HEAD or a non-hex ref value is null', () => {
  const s = scratch();
  try {
    assert.deepEqual(readBuildInfo(s.dir), { commit: null, builtAt: null });
    put(join(s.dir, 'real/HEAD'), `${SHA}\n`);
    symlinkSync(join(s.dir, 'real'), join(s.dir, '.git'));
    assert.equal(readBuildInfo(s.dir).commit, null);
    rmSync(join(s.dir, '.git'));
    put(join(s.dir, '.git'), 'not a gitdir line\n');
    assert.equal(readBuildInfo(s.dir).commit, null);
    rmSync(join(s.dir, '.git'));
    put(join(s.dir, '.git/HEAD'), 'garbage\n');
    assert.equal(readBuildInfo(s.dir).commit, null);
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
    put(join(s.dir, '.git/refs/heads/x'), 'not-a-sha\n');
    assert.equal(readBuildInfo(s.dir).commit, null);
    put(join(s.dir, '.git/HEAD'), `${SHA.toUpperCase()}\n`);
    assert.equal(readBuildInfo(s.dir).commit, null, 'only lower-case hex is a commit');
  } finally { s.cleanup(); }
});

test('readBuildInfo: a file over 64 KiB is not read', () => {
  const s = scratch();
  try {
    put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
    put(join(s.dir, '.git/refs/heads/x'), `${SHA}\n${'x'.repeat(65 * 1024)}`);
    assert.equal(readBuildInfo(s.dir).commit, null);
  } finally { s.cleanup(); }
});

test('readBuildInfo: builtAt is the mtime of the dist entry file, null without it', () => {
  const s = scratch();
  try {
    assert.equal(readBuildInfo(s.dir).builtAt, null);
    put(join(s.dir, 'dist/cli/main.js'), '');
    const when = new Date('2026-12-01T08:09:10.000Z');
    utimesSync(join(s.dir, 'dist/cli/main.js'), when, when);
    assert.equal(readBuildInfo(s.dir).builtAt, '2026-12-01T08:09:10.000Z');
  } finally { s.cleanup(); }
});

// FIFO：open 在没人写的 FIFO 上会一直阻塞。放进子进程里跑，卡住时 5 秒后被杀，测试照样得出结果。
function readInChild(repo: string): { timedOut: boolean; out: string } {
  const entry = new URL('../../src/shared/version.ts', import.meta.url).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { readBuildInfo } from ${JSON.stringify(entry)}; process.stdout.write(JSON.stringify(readBuildInfo(${JSON.stringify(repo)})));`],
  { timeout: 5000, encoding: 'utf8' });
  return { timedOut: r.error !== undefined, out: r.stdout };
}

test('readBuildInfo: a FIFO in place of HEAD, a ref file, packed-refs or commondir gives null and does not block', () => {
  for (const fifo of ['HEAD', 'refs/heads/x', 'packed-refs', 'commondir']) {
    const s = scratch();
    try {
      put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
      put(join(s.dir, '.git/refs/heads/x'), `${SHA}\n`);
      put(join(s.dir, '.git/packed-refs'), `${SHA} refs/heads/x\n`);
      put(join(s.dir, '.git/commondir'), '.\n');
      rmSync(join(s.dir, '.git', fifo));
      if (fifo === 'refs/heads/x') put(join(s.dir, '.git/HEAD'), 'ref: refs/heads/x\n');
      execFileSync('mkfifo', [join(s.dir, '.git', fifo)], { timeout: 5000 });
      const r = readInChild(s.dir);
      assert.equal(r.timedOut, false, `${fifo} as a FIFO blocked the read`);
      // HEAD / ref 文件 / commondir 是 FIFO 时读不到提交；packed-refs 是 FIFO 但松散 ref 在，照样读得到。
      const expected = fifo === 'packed-refs' ? COMMIT(SHA) : fifo === 'commondir' ? COMMIT(SHA) : null;
      assert.equal((JSON.parse(r.out) as { commit: string | null }).commit, expected, fifo);
    } finally { s.cleanup(); }
  }
});
