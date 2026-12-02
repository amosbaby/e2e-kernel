import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { E2kError } from '../shared/errors.ts';
import type { Home } from '../shared/paths.ts';

// 批准记录（设计 5.4）：人批准过的东西，由内核自己存在 $E2K_HOME/approvals.json。
// 只有内核写；启动时读一次，运行中以内存里的为准——磁盘上的文件被改了、删了、换成符号链接，都不会让内存里的批准降级，
// 只会让 externallyChanged() 报一声（给 status 和 doctor 当提示）。读不了就当没批准过（内核启动时读不了会拒绝启动，见 server.ts；R11）。
// 文件不在（absent）时内核要不要启动，见 absentApprovalsProblem：留底过、或 profiles/ 下有 <名>.login.json 这个文件（登录时选的模式存在这个文件里；文件在就算，不看内容、不看 profile 目录还在不在），不启动。

// 规范化后的放行声明；url 是规范化字符串（不带查询串）。
export interface Declaration { method: string; url: string; operation: string | null }
export type HostMode = 'default' | 'readonly' | 'deny';
export interface ApprovalRecord {
  rules: { hash: string; text: string } | null;
  writes: Record<string, Declaration[]>;
  hostModes: Record<string, HostMode>;
}
export type ApprovalsStatus = 'ok' | 'absent' | 'unreadable';

const MAX_BYTES = 2 * 1024 * 1024;
const TEMP_TRIES = 5;
const KEYS = ['hostModes', 'rules', 'schema', 'writes'];

const emptyRecord = (): ApprovalRecord => ({ rules: null, writes: {}, hostModes: {} });

function plain(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(o).sort().join(',') === keys.join(',');
}

// `__proto__` 作键会在后面按键赋值时改掉原型：当成坏文件。
function safeKeys(o: Record<string, unknown>): boolean {
  return !Object.keys(o).includes('__proto__');
}

function parseDeclaration(v: unknown): Declaration | null {
  if (!plain(v) || !exactKeys(v, ['method', 'operation', 'url'])) return null;
  if (typeof v.method !== 'string' || typeof v.url !== 'string') return null;
  if (v.operation !== null && typeof v.operation !== 'string') return null;
  return { method: v.method, url: v.url, operation: v.operation };
}

// 形状严格：多一个键、少一个键、值的类型不对，都是 null。
function parseRecord(text: string): ApprovalRecord | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!plain(v) || !exactKeys(v, KEYS) || v.schema !== 1) return null;
  let rules: ApprovalRecord['rules'] = null;
  if (v.rules !== null) {
    if (!plain(v.rules) || !exactKeys(v.rules, ['hash', 'text']) || typeof v.rules.hash !== 'string' || typeof v.rules.text !== 'string') return null;
    rules = { hash: v.rules.hash, text: v.rules.text };
  }
  if (!plain(v.writes) || !safeKeys(v.writes) || !plain(v.hostModes) || !safeKeys(v.hostModes)) return null;
  const writes: Record<string, Declaration[]> = {};
  for (const [k, list] of Object.entries(v.writes)) {
    if (!Array.isArray(list)) return null;
    const ds = list.map(parseDeclaration);
    if (ds.some((d) => d === null)) return null;
    writes[k] = ds as Declaration[];
  }
  const hostModes: Record<string, HostMode> = {};
  for (const [k, m] of Object.entries(v.hostModes)) {
    if (m !== 'default' && m !== 'readonly' && m !== 'deny') return null;
    hostModes[k] = m;
  }
  return { rules, writes, hostModes };
}

type Raw = { status: 'absent' } | { status: 'unreadable' } | { status: 'ok'; text: string };

// 按「不信任」读：不跟符号链接、O_NONBLOCK（换成 FIFO 也不会卡住）、必须是不超过 2 MB 的普通文件。
function readRaw(file: string): Raw {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { status: code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return { status: 'unreadable' };
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, got) > 0) return { status: 'unreadable' };   // 读的当中变大了
    return { status: 'ok', text: buf.subarray(0, got).toString('utf8') };
  } catch {
    return { status: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}

// 读不了（不是普通文件、符号链接、超 2 MB、坏 JSON、形状不对）和没有文件，都返回空记录，只靠 status 区分。
export function readApprovals(file: string): { record: ApprovalRecord; status: ApprovalsStatus } {
  const raw = readRaw(file);
  if (raw.status !== 'ok') return { record: emptyRecord(), status: raw.status };
  const record = parseRecord(raw.text);
  return record === null ? { record: emptyRecord(), status: 'unreadable' } : { record, status: 'ok' };
}

const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

// 磁盘上现在是什么：'absent'、'unreadable'，或 'ok:' 加内容哈希。
function labelOf(file: string): string {
  const raw = readRaw(file);
  if (raw.status !== 'ok') return raw.status;
  return parseRecord(raw.text) === null ? 'unreadable' : `ok:${digest(raw.text)}`;
}

// fsync：落盘用（测试可换）。
export interface StoreOptions { randomName?: () => string; fsync?: (fd: number) => void }

export class ApprovalStore {
  readonly startupStatus: ApprovalsStatus;
  private record: ApprovalRecord;
  private expected: string;   // 内核认为磁盘上该是什么（启动时读到的，或自己最后写出的）
  private readonly file: string;
  private readonly log: (line: string) => void;
  private readonly randomName: () => string;
  private readonly fsync: (fd: number) => void;

  private constructor(file: string, log: (line: string) => void, o: StoreOptions) {
    this.file = file;
    this.log = log;
    this.randomName = o.randomName ?? (() => randomBytes(6).toString('hex'));
    this.fsync = o.fsync ?? fsyncSync;
    const raw = readRaw(file);
    const parsed = raw.status === 'ok' ? parseRecord(raw.text) : null;
    if (raw.status === 'ok' && parsed !== null) {
      this.startupStatus = 'ok';
      this.record = parsed;
      this.expected = `ok:${digest(raw.text)}`;
    } else {
      this.startupStatus = raw.status === 'absent' ? 'absent' : 'unreadable';
      this.record = emptyRecord();
      this.expected = raw.status === 'absent' ? 'absent' : 'unreadable';
      if (this.startupStatus === 'unreadable') log('批准记录读不了：内核不会启动，start 会把它改名留底再拒绝');
    }
  }

  static open(file: string, log: (line: string) => void, o: StoreOptions = {}): ApprovalStore {
    return new ApprovalStore(file, log, o);
  }

  // 内存里的副本：改它不会改变批准。
  get(): ApprovalRecord {
    return structuredClone(this.record);
  }

  // 某个键下已批准的放行声明（副本）；没有这个键就是空列表。键不一定是自己人写的：只认自己的属性（'constructor' 之类不算）。
  writesFor(key: string): Declaration[] {
    return Object.hasOwn(this.record.writes, key) ? structuredClone(this.record.writes[key]!) : [];
  }

  // 某个主机（规范化后的）在登录时选的模式；没有为 null。键不一定是自己人写的：只认自己的属性（'constructor' 之类不算）。
  hostModeFor(host: string): HostMode | null {
    return Object.hasOwn(this.record.hostModes, host) ? this.record.hostModes[host]! : null;
  }

  // f 拿到副本，返回新记录。先落盘、成功了才换内存里的：太大、形状不对、写不出去，内存和磁盘都不变。
  update(f: (r: ApprovalRecord) => ApprovalRecord): void {
    const next = f(structuredClone(this.record));
    const text = `${JSON.stringify({ schema: 1, rules: next.rules, writes: next.writes, hostModes: next.hostModes })}\n`;
    if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new E2kError('needs-human', '批准记录太大');
    const back = parseRecord(text);
    if (back === null) throw new E2kError('internal', '批准记录的形状不对');   // 写出去自己读不回来的东西不写
    this.writeAtomic(text);
    this.record = back;
    this.expected = `ok:${digest(text)}`;
  }

  // 磁盘上现在的样子和内核认为的不一样（被改、被删、读不了）。每次读一次磁盘；只用来报提示，从不把磁盘内容读回内存。
  externallyChanged(): boolean {
    return labelOf(this.file) !== this.expected;
  }

  // 同目录随机名临时文件（O_EXCL、不跟符号链接、0600）写完再 rename；撞名换一个名字，绝不覆盖已有的文件。
  private writeAtomic(text: string): void {
    const dir = dirname(this.file);
    for (let i = 0; i < TEMP_TRIES; i++) {
      const tmp = join(dir, `.${basename(this.file)}.${this.randomName()}.tmp`);
      let fd: number;
      try {
        fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'ELOOP') continue;
        this.log(`批准记录写不出去（${code ?? 'error'}）`);
        throw new E2kError('needs-human', '批准记录写不进磁盘');
      }
      try {
        fchmodSync(fd, 0o600);
        const bytes = Buffer.from(text, 'utf8');
        let at = 0;
        while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at);
        this.fsync(fd);   // 内容先落盘再 rename：断电后不会只剩一个空文件
        closeSync(fd);
        fd = -1;
        renameSync(tmp, this.file);
        this.syncDir(dir);
        return;
      } catch (e) {
        if (fd >= 0) closeSync(fd);
        try { unlinkSync(tmp); } catch { /* 已经没了 */ }
        this.log(`批准记录写不出去（${(e as NodeJS.ErrnoException).code ?? 'error'}）`);
        throw new E2kError('needs-human', '批准记录写不进磁盘');
      }
    }
    this.log('批准记录写不出去（临时文件名一直撞名）');
    throw new E2kError('needs-human', '批准记录写不进磁盘');
  }

  // rename 之后对目录 fsync，让改名本身落盘。rename 已经成功，这一步出错（有的文件系统不支持）只记日志，不算写失败。
  private syncDir(dir: string): void {
    let fd = -1;
    try {
      fd = openSync(dir, constants.O_RDONLY);
      this.fsync(fd);
    } catch (e) {
      this.log(`批准记录所在目录没能 fsync（${(e as NodeJS.ErrnoException).code ?? 'error'}）`);
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }
}

// ---- 批准记录不存在时，内核该不该启动（R11） ----

export const KEPT_ASIDE_PREFIX = 'approvals.json.unreadable-';

// 留底的文件名只用来显示：不是安全字符的换成 ?，限长。
const shownName = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '?').slice(0, 80);

export type AbsentApprovalsProblem = { kind: 'kept-aside' | 'logged-in'; message: string };

function hasLoginRecord(home: Home): boolean {
  let names: string[];
  try {
    names = readdirSync(home.profilesDir);
  } catch {
    return false;   // 目录不存在或读不了：没有可看的登录记录
  }
  return names.some((n) => {
    if (!n.endsWith('.login.json')) return false;
    try {
      return lstatSync(join(home.profilesDir, n)).isFile();
    } catch {
      return false;   // 列目录和 lstat 之间被删了
    }
  });
}

// 批准记录不存在时调：登录时选的只读、不允许模式只存在这个文件里，它没了而这些模式还可能存在过，内核不能当没事一样启动（会按默认放行）。
// 先看有没有留底文件（approvals.json.unreadable-*，是上一次读不了时留下的），再看 profiles/ 下有没有 `.login.json` 结尾的普通文件（R11 裁定：文件在就算登录过，坏文件、profile 目录已删的也算，失败关闭；符号链接、目录不算，和读取登录记录时一致）。都没有（全新安装、或人已按提示清理）返回 null。
// 只读，不改任何东西；内核启动和 doctor 共用。
export function absentApprovalsProblem(home: Home): AbsentApprovalsProblem | null {
  let aside: string | undefined;
  try {
    aside = readdirSync(home.root).filter((n) => n.startsWith(KEPT_ASIDE_PREFIX)).sort()[0];
  } catch {
    aside = undefined;
  }
  if (aside !== undefined) {
    return { kind: 'kept-aside', message: `有留底的批准记录 ${shownName(aside)}：放回能读的版本并改名为 approvals.json，或确认后删掉它和 profiles/ 下的 *.login.json 再启动（登录时选的只读、不允许模式会丢失，之后要重新 login 选）` };
  }
  if (hasLoginRecord(home)) {
    return { kind: 'logged-in', message: '批准记录不存在，但有 profile 登录过：登录时选的模式（只读、不允许）已经丢失。放回能读的 approvals.json，或确认后删掉 profiles/ 下的 *.login.json 再启动，之后对要只读或不允许的主机重新 login 选模式' };
  }
  return null;
}
