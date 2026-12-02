import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// 相对 import.meta.url 解析，这样从 src/ 和 dist/ 运行都能找到仓库根的 package.json。
const packageJsonUrl = new URL('../../package.json', import.meta.url);

export function kernelVersion(): string {
  const parsed: unknown = JSON.parse(readFileSync(packageJsonUrl, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    typeof parsed.version !== 'string'
  ) {
    throw new Error('package.json has no string "version" field');
  }
  return parsed.version;
}

// ---- 构建信息（R17）----
// 内核在 status 里报自己是哪一版：提交号读 .git 里的几个小文件（不走 shell、不起子进程），构建时间取 dist 入口文件的 mtime。
// 任何一步不成立都是 null，不抛错。

const MAX_GIT_FILE_BYTES = 64 * 1024;
const FULL_SHA = /^[0-9a-f]{40}$/;
const REF_NAME = /^refs\/[A-Za-z0-9._/-]+$/;

// 只读小文件：O_NOFOLLOW（最后一段是符号链接就读不了）、必须是普通文件、不超过 64 KiB。读不了返回 null。
function readSmallFile(path: string): string | null {
  let fd: number;
  try {
    // O_NONBLOCK：路径被换成没人写的 FIFO 时 open 不会永久阻塞；随后的 isFile() 把它拒掉。
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_GIT_FILE_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function firstLine(text: string): string {
  const i = text.indexOf('\n');
  return (i < 0 ? text : text.slice(0, i)).replace(/\r$/, '');
}

function isInside(root: string, path: string): boolean {
  return path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

// 第 1 步：仓库根下的 .git 是目录就是 gitdir；是文件时内容须是一行 `gitdir: <路径>`（相对路径按仓库根解析）。
function findGitDir(repoRoot: string): string | null {
  const dotGit = join(repoRoot, '.git');
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return realpathOrNull(dotGit);
  if (!st.isFile()) return null;
  const text = readSmallFile(dotGit);
  if (text === null) return null;
  const m = /^gitdir: (.+)$/.exec(firstLine(text));
  return m === null ? null : realpathOrNull(resolve(repoRoot, m[1]!));
}

function readCommit(repoRoot: string): string | null {
  const gitdir = findGitDir(repoRoot);
  if (gitdir === null) return null;
  // 第 2 步：commondir 文件（相对 gitdir）；没有就是 gitdir 自己。
  let common = gitdir;
  const commonText = readSmallFile(join(gitdir, 'commondir'));
  if (commonText !== null) {
    const rel = firstLine(commonText).trim();
    if (rel === '') return null;
    const resolved = realpathOrNull(resolve(gitdir, rel));
    if (resolved === null) return null;
    common = resolved;
  }
  // 第 3 步：HEAD 是 40 位十六进制（detached）直接取，是 `ref: refs/…` 就按 ref 名去找。
  const headText = readSmallFile(join(gitdir, 'HEAD'));
  if (headText === null) return null;
  const head = firstLine(headText).trim();
  let sha: string | null = null;
  if (FULL_SHA.test(head)) {
    sha = head;
  } else if (head.startsWith('ref: ')) {
    sha = readRef(common, head.slice('ref: '.length).trim());
  }
  // 第 4 步：结果须是 40 位十六进制。
  return sha !== null && FULL_SHA.test(sha) ? sha.slice(0, 12) : null;
}

function readRef(common: string, ref: string): string | null {
  if (!REF_NAME.test(ref)) return null;
  if (ref.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  const file = join(common, ref);
  if (!isInside(common, file)) return null;
  // 目录一路上的符号链接 O_NOFOLLOW 管不到：取真实路径再确认还在 commondir 里。文件不存在不是错，接着查 packed-refs。
  let real: string | null = null;
  try {
    if (lstatSync(file).isSymbolicLink()) return null;
    real = realpathSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  if (real !== null) {
    if (!isInside(common, real)) return null;
    const text = readSmallFile(real);
    return text === null ? null : firstLine(text).trim();
  }
  const packed = readSmallFile(join(common, 'packed-refs'));
  if (packed === null) return null;
  for (const line of packed.split('\n')) {
    const m = /^([0-9a-f]{40}) (\S+)$/.exec(line.replace(/\r$/, ''));
    if (m !== null && m[2] === ref) return m[1]!;
  }
  return null;
}

function readBuiltAt(repoRoot: string): string | null {
  try {
    return statSync(join(repoRoot, 'dist', 'cli', 'main.js')).mtime.toISOString();
  } catch {
    return null;
  }
}

export interface BuildInfo { commit: string | null; builtAt: string | null }

export function readBuildInfo(repoRoot: string): BuildInfo {
  return { commit: readCommit(repoRoot), builtAt: readBuiltAt(repoRoot) };
}

// 这份代码所在仓库的根（从 src/ 和 dist/ 运行都一样，和上面的 package.json 同一个相对位置）。
export function repoRootDir(): string {
  return fileURLToPath(new URL('../../', import.meta.url));
}
