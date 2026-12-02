import { chmodSync, closeSync, constants, fchmodSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { basename, dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { NAVIGATION_TIMEOUT_MS } from '../driver/types.ts';
import type { BrowserInfo, Capabilities, Driver, Instance } from '../driver/types.ts';
import { E2kError } from '../shared/errors.ts';
import type { ErrorCode } from '../shared/errors.ts';
import { assertSocketPathFits, ensurePrivateDir, resolveInside } from '../shared/paths.ts';
import type { Home } from '../shared/paths.ts';
import { KERNEL_SKIP_KEYS, MAX_LINE_BYTES, PROTOCOL_FEATURES, PROTOCOL_VERSION, SESSION_ID, exitCodeFor, openExitCode, parseRequest, validateParams } from '../shared/protocol.ts';
import type { Request, Response, SessionInfo } from '../shared/protocol.ts';
import { redactDeep, redactText, safely } from '../shared/redact.ts';
import { kernelVersion, readBuildInfo, repoRootDir } from '../shared/version.ts';
import { Approvals, osascriptDialog } from './approval.ts';
import type { Dialog, PendingApproval } from './approval.ts';
import { WaitLogFolder } from './wait-log.ts';
import { macFocus } from './focus.ts';
import type { FocusKeeper } from './focus.ts';
import type { RulesState } from './mode.ts';
import { ApprovalStore, absentApprovalsProblem } from './approval-store.ts';
import { createRulesResolver } from './rules.ts';
import { slugFor } from '../insights/events.ts';
import { insightsEnabled } from '../insights/types.ts';
import { listProfiles } from './profiles.ts';
import type { ProfileInfo } from './profiles.ts';
import { SessionManager } from './sessions.ts';
import { policy } from './write-policy.ts';

// 内核进程（设计 5.1）：单实例、只给当前用户用的 Unix socket、一条连接一问一答，请求交给 SessionManager。

export interface KernelOptions {
  home: Home; driver: Driver; idleMs?: number; keepRuns?: number;
  insights?: boolean;        // 使用建议开关；缺省看环境变量 E2K_INSIGHTS（=off 关）
  stopDeadlineMs?: number;   // stop() 等会话收尾的期限，过了就直接停浏览器实例并退出
  dialog?: Dialog;           // 向人弹确认框的实现，缺省是 macOS 原生对话框；测试和 --no-dialogs 传别的
  focus?: FocusKeeper;       // 把前台还给用户应用的实现，缺省 macFocus()（非 macOS 上什么也不做）；测试一律传 noFocus 或假的
  now?: () => number;        // 时钟（毫秒）：待批框的计时和等批日志折叠用，测试传假的；缺省 Date.now
  headless?: boolean;        // 无头内核（e2k start --headless）：浏览器无头、不弹框、不能 login；浏览器本身无不无头由 driver 决定，这里只管内核的行为
}
// abort()：关停进行中时再来一次停止信号用——不再等任何期限，直接停浏览器实例、断开连接、清理文件。
export interface KernelHandle { stop(): Promise<void>; abort(): Promise<void> }
// build：这个内核启动时读到的构建信息（R17）；commit 是提交号前 12 位、builtAt 是 dist 入口文件的 mtime，读不到为 null；
// features 是 PROTOCOL_FEATURES。旧内核没有这个字段。
export interface BuildStatus { commit: string | null; builtAt: string | null; startedAt: string; features: number }
export interface StatusResult { version: string; pid: number; home: string; build: BuildStatus;
  driver: { name: string; capabilities: Capabilities; browser?: BrowserInfo }; instance: 'stopped' | 'running'; sessions: SessionInfo[]; profiles: ProfileInfo[]; rules: RulesState; pendingApprovals: PendingApproval[]; headless?: true }

const DEFAULT_IDLE_MS = 15 * 60_000;
const DEFAULT_KEEP_RUNS = 20;
// 关停要等进行中的 open 落定，最长一次导航超时；驱动卡住时会更久，所以另给一个期限。
const DEFAULT_STOP_DEADLINE_MS = NAVIGATION_TIMEOUT_MS + 15_000;
// drain 用完整个期限还没完时，直接停实例至少再给这么久；关停总时长因此不超过「期限 + 这段」。
const INSTANCE_STOP_GRACE_MS = 1_000;
const READ_LINE_MS = 5_000;
const PROBE_WINDOW_MS = 2_000;
const PROBE_INTERVAL_MS = 200;
const INTERNAL_MESSAGE = '内核内部错误，详见 kernel.log';

function alreadyRunning(): E2kError {
  return new E2kError('usage', '内核已在运行');
}

// ---- 日志 ----

// kernel.log：0600，不跟随符号链接。每行先脱敏；脱敏出错写固定标记，写不了也不影响内核。
export class KernelLog {
  private fd: number | undefined;

  constructor(path: string) {
    this.fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    fchmodSync(this.fd, 0o600);
  }

  write(line: string): void {
    if (this.fd === undefined) return;
    try {
      // 一条日志一行：CR、LF 各换成一个空格，调用方没处理好换行（比如多行 stack）也伪造不出多行。
      writeSync(this.fd, `${new Date().toISOString()} ${safely(() => redactText(line)).replace(/[\r\n]/g, ' ')}\n`);
    } catch {
      // 日志写不了也不能影响请求和收尾。
    }
  }

  // 关掉以后不再写：fd 号可能已经被别的文件复用。
  close(): void {
    const fd = this.fd;
    this.fd = undefined;
    if (fd !== undefined) closeSync(fd);
  }
}

// 给驱动的 onListenerError（CLI 建驱动时传入）：每个监听器错误往 kernel.log 追加一行，先脱敏再并成一行；
// 脱敏出错写固定标记。本身绝不抛错：抛出去会被驱动当成未捕获异常。
export function listenerErrorLogger(home: Home): (e: unknown) => void {
  return (e) => {
    try {
      const log = new KernelLog(resolveInside(home.root, relative(home.root, home.logFile)));
      try {
        log.write(`驱动监听器出错：${safely(() => redactText(String(e instanceof Error ? e.message : e)).replace(/[\r\n]+/g, ' '))}`);
      } finally {
        log.close();
      }
    } catch {
      // 日志打不开也不能带垮内核。
    }
  };
}

// ---- 单实例 ----

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function canConnect(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(path);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => { s.destroy(); resolve(false); });
  });
}

// EPERM：进程在，只是不归我们管，也算活着。
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readPid(path: string): number | null {
  try {
    const text = readFileSync(path, 'utf8').trim();
    return /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

// 独占创建 pid 文件并写入自己的 pid。已存在返回 false。
function createPidFile(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  try {
    writeSync(fd, String(process.pid));
  } catch (e) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw e;
  }
  closeSync(fd);
  return true;
}

// 只删内容是自己 pid 的那份：别的内核的锁不碰。
function removeOwnPidFile(path: string): void {
  try {
    if (readFileSync(path, 'utf8').trim() === String(process.pid)) unlinkSync(path);
  } catch {
    // 已经不在了，或读不了：都不是自己的锁。
  }
}

// pid 文件独占创建，加进程判活和 socket 探活。残留（进程已不在、内容不是 pid）删掉后只重来一次。
// 已知的残余（M1 接受，不修）：两个启动同时碰上同一份残留时，一个刚删掉残留并写下自己的 pid 文件，
// 另一个可能紧接着把它当残留删掉，留下毫秒级的窗口；Chromium 对 user data 目录自己的单实例锁是最后一道。
async function acquirePidFile(pidFile: string, socket: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    if (createPidFile(pidFile)) return;
    if (attempt > 0) throw alreadyRunning();
    const pid = readPid(pidFile);
    if (pid !== null && processAlive(pid)) {
      const until = Date.now() + PROBE_WINDOW_MS;
      for (;;) {
        if (await canConnect(socket)) throw alreadyRunning();
        if (Date.now() >= until) break;
        await sleep(PROBE_INTERVAL_MS);
      }
      throw new E2kError('needs-human', 'kernel.pid 指向一个活着的进程，但内核的 socket 不通', '确认没有内核在运行后删除 kernel.pid 再启动');
    }
    rmSync(pidFile, { force: true });
  }
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: NodeJS.ErrnoException): void => { reject(e.code === 'EADDRINUSE' ? alreadyRunning() : e); };
    server.once('error', onError);
    server.listen(path, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

// ---- 关停 ----

// p 在 ms 内成功落定返回 true；超时、被拒绝、或 cancel 先到（abort）都返回 false，并清掉计时器。
function completesWithin(p: Promise<unknown>, ms: number, cancel: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(false); }, ms); });
  return Promise.race([p.then(() => true, () => false), timeout, cancel.then(() => false)]).finally(() => { clearTimeout(timer); });
}

// 记下驱动启动过、还没关掉的实例：关停超过期限时绕过 SessionManager 直接停它们。
function trackInstances(driver: Driver, live: Set<Instance>): Driver {
  return {
    name: driver.name,
    capabilities: driver.capabilities,
    get browser() { return driver.browser; },
    selfCheck: () => driver.selfCheck(),
    async launch(profile) {
      const inst = await driver.launch(profile);
      live.add(inst);
      inst.onClosed(() => { live.delete(inst); });
      return inst;
    },
  };
}

// ---- 批准记录（R11） ----

const two = (n: number): string => String(n).padStart(2, '0');

// 读不了的批准记录改名留底（approvals.json.unreadable-<yyyymmddHHMMss>，同名已有就加序号）：留给人看，也让下一次启动读到「不存在」而不是反复撞同一个坏文件。
function keepAside(file: string): string {
  const d = new Date();
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  for (let i = 0; i < 100; i++) {
    const name = `${basename(file)}.unreadable-${stamp}${i === 0 ? '' : `-${i}`}`;
    const target = join(dirname(file), name);
    if (exists(target)) continue;
    try {
      renameSync(file, target);
    } catch {
      break;
    }
    return name;
  }
  throw new E2kError('needs-human', '批准记录读不了，也没能改名留底', '检查 $E2K_HOME/approvals.json：确认后删掉它或放回能读的版本再启动');
}

// ---- 启动 ----

export async function startKernel(o: KernelOptions): Promise<KernelHandle> {
  process.umask(0o077);
  const { home } = o;
  ensurePrivateDir(home.root);
  assertSocketPathFits(home.socket);
  const inside = (path: string): string => resolveInside(home.root, relative(home.root, path));
  const pidFile = inside(home.pidFile);
  const socketPath = inside(home.socket);
  const logFile = inside(home.logFile);

  await acquirePidFile(pidFile, socketPath);
  let log: KernelLog | undefined;
  let store: ApprovalStore | undefined;
  const server = createServer({ allowHalfOpen: true });
  try {
    log = new KernelLog(logFile);
    if (exists(socketPath)) {
      if (await canConnect(socketPath)) throw alreadyRunning();
      rmSync(socketPath, { force: true });   // 被强杀的内核留下的 socket 文件
    }
    // 读批准记录放在「已在运行」检查之后（另一个内核在跑时不动它的文件）、listen 之前（拒绝启动时还没有 socket）。
    // 读不了：改名留底再拒绝（失败关闭）；不存在：有留底文件、或有 profile 登录过（登录时选的模式存在这个文件里，丢了），也拒绝；都没有才照常启动。
    const logLine = (line: string): void => { log?.write(line); };
    store = ApprovalStore.open(home.approvalsFile, logLine);
    if (store.startupStatus === 'unreadable') {
      const name = keepAside(home.approvalsFile);
      logLine(`批准记录读不了：已留底为 ${name}，内核不启动`);
      throw new E2kError('needs-human', `批准记录读不了，已留底为 ${name}；确认后删掉它或放回能读的版本再启动`);
    }
    if (store.startupStatus === 'absent') {
      const problem = absentApprovalsProblem(home);
      if (problem !== null) {
        logLine(`批准记录不存在，内核不启动（${problem.kind === 'kept-aside' ? '有留底文件' : '有 profile 登录过'}）`);
        throw new E2kError('needs-human', problem.message);
      }
    }
    await listen(server, socketPath);
    try {
      chmodSync(socketPath, 0o600);
    } catch (e) {
      server.close();
      throw e;
    }
  } catch (e) {
    log?.close();
    removeOwnPidFile(pidFile);
    throw e;
  }
  return serve(o, server, log, pidFile, store);
}

function serve(o: KernelOptions, server: Server, log: KernelLog, pidFile: string, store: ApprovalStore): KernelHandle {
  const { home, driver } = o;
  const version = kernelVersion();
  const build: BuildStatus = { ...readBuildInfo(repoRootDir()), startedAt: new Date().toISOString(), features: PROTOCOL_FEATURES };
  const stopDeadlineMs = o.stopDeadlineMs ?? DEFAULT_STOP_DEADLINE_MS;
  const instances = new Set<Instance>();
  // 唯一组装 SessionDeps 的地方（批准记录已在 startKernel 里读好）。
  const modes = createRulesResolver(home.rulesFile, store);
  const dialog = o.dialog ?? osascriptDialog();
  dialog.prepare?.();   // 提前问 launchctl：弹不出框的内核，第一次要批准的 ask 就能直接回 22
  const clock = o.now ?? Date.now;
  const approvals = new Approvals(dialog, (line) => { log.write(line); }, { now: clock });
  const waitLog = new WaitLogFolder(clock, () => approvals.pending().map((p) => p.id));
  const sessions = new SessionManager({
    driver: trackInstances(driver, instances), home, modes, store, policy,
    idleMs: o.idleMs ?? DEFAULT_IDLE_MS, keepRuns: o.keepRuns ?? DEFAULT_KEEP_RUNS, insights: o.insights ?? insightsEnabled(process.env), now: () => new Date(),
    kernelVersion: version, log: (line) => { log.write(line); },
    approvals,
    ...(o.headless === true ? { headless: true } : {}),
    focus: o.focus ?? macFocus({ log: (line) => { log.write(line); }, isOurBrowser: (id) => id === driver.browser?.bundleId }),
  });
  const connections = new Set<Socket>();
  const answering = new Set<Promise<void>>();

  // 先重读规则文件再报：status 看到的是此刻磁盘上的状态（改坏了会带 error）。
  const status = (): StatusResult => {
    modes.refresh();
    return {
      version, pid: process.pid, home: home.root, build: { ...build }, driver: { name: driver.name, capabilities: { ...driver.capabilities }, ...(driver.browser === undefined ? {} : { browser: { ...driver.browser } }) },
      instance: sessions.instanceState(), sessions: sessions.list(),
      profiles: listProfiles(home), rules: modes.state(), pendingApprovals: approvals.pending(),
      ...(o.headless === true ? { headless: true as const } : {}),
    };
  };

  const dispatch = async (req: Request): Promise<unknown> => {
    switch (req.method) {
      case 'status':
        validateParams('status', req.params);
        return status();
      case 'open':
        return sessions.open(validateParams('open', req.params));
      case 'step':
        return sessions.step(validateParams('step', req.params));
      case 'close':
        return sessions.close(validateParams('close', req.params));
      case 'login.begin':
        return sessions.loginBegin(validateParams('login.begin', req.params));
      case 'login.end':
        return sessions.loginEnd(validateParams('login.end', req.params));
    }
  };

  // E2kError 原样回给调用方；别的异常只回固定消息，原始消息和堆栈脱敏后进日志。
  const wireError = (e: unknown, method: string, id: string): { code: E2kError['code']; message: string; next?: string } => {
    if (e instanceof E2kError) return e.next === undefined ? { code: e.code, message: e.message } : { code: e.code, message: e.message, next: e.next };
    log.write(`${method} ${id} 内部错误：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return { code: 'internal', message: INTERNAL_MESSAGE };
  };

  // 回应整个过一遍脱敏；脱敏或序列化出错就回固定的内部错误，绝不退回去输出原文。
  const encode = (resp: Response): { line: string; code: ErrorCode | 'ok' } => {
    try {
      return { line: JSON.stringify(redactDeep(resp, { skipKeys: KERNEL_SKIP_KEYS })), code: resp.ok ? 'ok' : resp.error.code };
    } catch {
      log.write(`${resp.id} 回应脱敏失败`);
      const fallback: Response = { v: PROTOCOL_VERSION, id: resp.id, ok: false, error: { code: 'internal', message: INTERNAL_MESSAGE } };
      return { line: JSON.stringify(fallback), code: 'internal' };
    }
  };

  // 日志行的会话 id：step、close 取请求里的，open 取回应里的；只认固定格式 s-xxxxxx，别的一律不记。
  const sessionField = (method: string, params: unknown, result: unknown): string | null => {
    const holder = method === 'open' ? result : method === 'step' || method === 'close' ? params : null;
    const id = typeof holder === 'object' && holder !== null ? (holder as { session?: unknown }).session : undefined;
    return typeof id === 'string' && SESSION_ID.test(id) ? id : null;
  };

  // 日志行的退出码：失败的按错误码，成功的按 CLI 看到同一份回应时会退出的码（step 和 close 的 exit 在回应里，open 看登录墙和身份）。
  const exitField = (method: string, code: ErrorCode | 'ok', result: unknown): number => {
    if (code !== 'ok') return exitCodeFor(code);
    const exit = typeof result === 'object' && result !== null ? (result as { exit?: unknown }).exit : undefined;
    if ((method === 'step' || method === 'close') && typeof exit === 'number' && Number.isInteger(exit) && exit >= 0 && exit <= 255) return exit;
    return method === 'open' ? openExitCode((result ?? {}) as object) : 0;
  };

  // 请求解析不出来时 id 写 "-"。日志一行：时间 方法 请求 id 结果码 耗时 [session=会话] exit=退出码 [usage=类别]；
  // 不记参数和回应内容：会话 id 只认固定格式，类别是固定的词（insights 的 slugFor，从消息映射而来，原消息不进日志）。
  const answer = async (line: string): Promise<string> => {
    const started = Date.now();
    let id = '-';
    let method = '-';
    let approvalId: string | undefined;
    let session: string | null = null;
    let slug: string | null = null;
    let result: unknown;
    let resp: Response;
    try {
      const req = parseRequest(line);
      id = req.id;
      method = req.method;
      session = sessionField(method, req.params, null);
      result = await dispatch(req);
      session ??= sessionField(method, null, result);
      resp = { v: PROTOCOL_VERSION, id, ok: true, result };
    } catch (e) {
      if (e instanceof E2kError && e.code === 'wait-approval') approvalId = e.approvalId;
      if (e instanceof E2kError) slug = slugFor(e.code, e.message);
      resp = { v: PROTOCOL_VERSION, id, ok: false, error: wireError(e, method, id) };
    }
    const out = encode(resp);
    const entry = `${method} ${id} ${out.code} ${Date.now() - started}ms${session === null ? '' : ` session=${session}`} exit=${exitField(method, out.code, result)}${slug === null ? '' : ` usage=${slug}`}`;
    // 等批的重试按待批 id 折叠成少数几行；别的回应照旧一条一行。
    const toLog = out.code === 'wait-approval' && approvalId !== undefined ? waitLog.line(approvalId, entry) : entry;
    if (toLog !== null) log.write(toLog);
    return `${out.line}\n`;
  };

  // 一条连接一问一答：读到第一个 \n；超长或 5 秒内没读完一行就断开。
  server.on('connection', (sock: Socket) => {
    connections.add(sock);
    const chunks: Buffer[] = [];
    let size = 0;
    let gotLine = false;
    const timer = setTimeout(() => { sock.destroy(); }, READ_LINE_MS);
    sock.on('error', () => { /* 对端断开之类：这条连接作废即可 */ });
    sock.on('close', () => {
      clearTimeout(timer);
      connections.delete(sock);
    });
    sock.on('end', () => { if (!gotLine) sock.destroy(); });
    sock.on('data', (chunk: Buffer) => {
      if (gotLine) return;
      const nl = chunk.indexOf(0x0a);
      const part = nl < 0 ? chunk : chunk.subarray(0, nl);
      size += part.length;
      if (size > MAX_LINE_BYTES) {
        gotLine = true;
        sock.destroy();
        return;
      }
      chunks.push(part);
      if (nl < 0) return;
      gotLine = true;
      clearTimeout(timer);
      const done = answer(Buffer.concat(chunks).toString('utf8'))
        .then((reply) => { if (!sock.destroyed) sock.end(reply); }, () => { sock.destroy(); });
      answering.add(done);
      void done.finally(() => { answering.delete(done); });
    });
  });
  server.on('error', (e: Error) => { log.write(`socket 服务出错：${e.message}`); });

  // 顺序：会话收尾（关停开始后 SessionManager 对新调用一律回 busy）→ 关 socket 服务 → 删 pid 文件。
  // 收尾有期限：过了、或收尾本身出错，就直接停驱动实例，照样往下走。总时长不超过「期限 + INSTANCE_STOP_GRACE_MS」。
  // abort()：所有等待立刻作废，只发出停实例的调用，然后断开连接、清理文件。
  let abortNow = (): void => {};
  const aborted = new Promise<void>((resolve) => { abortNow = resolve; });
  const shutdown = async (): Promise<void> => {
    dialog.close?.();   // 还开着的批准框收掉：内核停了，答了也没人收
    const until = Date.now() + stopDeadlineMs;
    const drain = sessions.shutdown().catch((e: unknown) => {
      log.write(`关停收尾失败：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      throw e;
    });
    const drained = await completesWithin(drain, stopDeadlineMs, aborted);
    if (!drained) {
      log.write(`关停超过 ${stopDeadlineMs} 毫秒仍未完成，直接停浏览器实例`);
      await completesWithin(Promise.allSettled([...instances].map((i) => i.stop())), INSTANCE_STOP_GRACE_MS, aborted);
    }
    const closed = new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    // 已经在回话的连接等它写完（同一个期限内），其余的连接直接断开。
    await completesWithin(Promise.allSettled([...answering]), Math.max(0, until - Date.now()), aborted);
    for (const sock of connections) sock.destroy();
    await closed;
    removeOwnPidFile(pidFile);
    log.close();
  };

  let stopped: Promise<void> | undefined;
  return {
    stop: () => (stopped ??= shutdown()),
    abort: () => { abortNow(); return (stopped ??= shutdown()); },
  };
}
