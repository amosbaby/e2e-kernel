import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Check, Driver } from '../driver/types.ts';
import type { StatusResult } from '../kernel/server.ts';
import { call } from '../shared/client.ts';
import { redactText, safely } from '../shared/redact.ts';
import { PROFILE_STATE_TEXT, lastLoginText } from './format.ts';
import { absentApprovalsProblem } from '../kernel/approval-store.ts';
import { defaultManagerName } from '../kernel/approval.ts';
import { DEFAULT_PROFILE, listProfiles } from '../kernel/profiles.ts';
import { inspectRules } from '../kernel/rules.ts';
import { E2kError } from '../shared/errors.ts';
import { assertSocketPathFits, ensurePrivateDir } from '../shared/paths.ts';
import type { Home } from '../shared/paths.ts';
import { PROTOCOL_FEATURES } from '../shared/protocol.ts';
import { kernelVersion, readBuildInfo, repoRootDir } from '../shared/version.ts';

// e2k doctor 的自检项。每项只读不改：状态目录不存在时不替人建。

const MIN_NODE: readonly [number, number, number] = [24, 12, 0];

function nodeVersionCheck(): Check {
  const have = process.versions.node;
  const [a = 0, b = 0, c = 0] = have.split('.').map((x) => Number.parseInt(x, 10));
  const ok = a !== MIN_NODE[0] ? a > MIN_NODE[0] : b !== MIN_NODE[1] ? b > MIN_NODE[1] : c >= MIN_NODE[2];
  const need = MIN_NODE.join('.');
  return ok
    ? { name: 'node-version', ok, detail: `Node ${have}` }
    : { name: 'node-version', ok, detail: `Node ${have}，需要 ≥ ${need}`, fix: `安装 Node ${need} 或更新的版本` };
}

function platformCheck(): Check {
  return { name: 'platform', ok: true, detail: process.platform === 'darwin' ? 'darwin' : `${process.platform}：v1 只在 macOS 上验证` };
}

// 把 E2kError 变成一条失败的检查；别的异常照常抛。
function failed(name: string, e: unknown): Check {
  if (!(e instanceof E2kError)) throw e;
  return e.next === undefined ? { name, ok: false, detail: e.message } : { name, ok: false, detail: e.message, fix: e.next };
}

function homeCheck(home: Home): Check {
  const name = 'home-permissions';
  try {
    lstatSync(home.root);
  } catch {
    return { name, ok: true, detail: `${home.root} 还不存在，start 时会建成 0700` };
  }
  try {
    ensurePrivateDir(home.root);   // 目录已存在：只检查，不改
    return { name, ok: true, detail: `${home.root} 是 0700` };
  } catch (e) {
    return failed(name, e);
  }
}

function socketCheck(home: Home): Check {
  const name = 'socket-path-length';
  try {
    assertSocketPathFits(home.socket);
    return { name, ok: true, detail: `${Buffer.byteLength(home.socket, 'utf8')} 字节` };
  } catch (e) {
    return failed(name, e);
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// 每个 profile 的状态和最近一次 login（default 一定列，其余是 profiles 下的真目录）。只查不建；「没 login 过」不算失败：fresh home 上这一项是 ok。
// ok 只在 profiles 目录或 profile 目录已存在、却不满足状态目录的权限规则时为 false。
// provider：当前浏览器的 provider（内核在跑用它报的，不然用这个 CLI 自己的驱动的）；profile 记的绑定和它不一致只是提醒（ok 仍为 true）：
// 之后对这个 profile 的 open、login 会被拒绝（22）。没有绑定记录、或不知道 provider 时什么都不说。
function profileChecks(home: Home, provider: string | undefined, selfCmd: string): Check[] {
  const base = exists(home.profilesDir);
  if (base) {
    try {
      ensurePrivateDir(home.profilesDir);   // 已存在：只检查，不改
    } catch (e) {
      return [failed(`profile-${DEFAULT_PROFILE}`, e)];
    }
  }
  return listProfiles(home).map((info): Check => {
    const name = `profile-${info.name}`;
    try {
      const dir = join(home.profilesDir, info.name);
      if (exists(dir)) ensurePrivateDir(dir);
    } catch (e) {
      return failed(name, e);
    }
    const login = info.lastLogin === null
      ? '从没用 login 登录过（会话窗口里手动登录不会记在这里）'
      : `最近一次 login ${lastLoginText(info)}`;
    const detail = `profiles/${info.name} ${PROFILE_STATE_TEXT[info.state]}；${login}`;
    if (info.bound === null || provider === undefined || info.bound === provider) {
      return { name, ok: true, detail: info.bound === null ? detail : `${detail}；绑定 ${info.bound}` };
    }
    return { name, ok: true, detail: `${detail}；绑定 ${info.bound}，当前浏览器是 ${provider}：open 和 login 会被拒绝（22）`,
      fix: `重启内核，换回 ${info.bound} 的浏览器（${selfCmd} start --browser <预置>），或用 --profile <组>/<槽> 另开一个 profile` };
  });
}

// 域名规则：自己读规则文件和批准记录，不要内核在跑。没有文件不算失败；文件有错 open 会被拒绝，批准记录读不了
// 内核不会启动，批准记录不存在而有留底文件或有 profile 登录过，内核也不会启动，都算失败；有未批准的改动只是提醒。
function rulesCheck(home: Home, selfCmd: string): Check {
  const name = 'rules';
  const r = inspectRules(home.rulesFile, home.approvalsFile);
  const { error } = r.file;
  if (error !== null) return { name, ok: false, detail: safely(() => redactText(error)), fix: `改好 $E2K_HOME/rules.json，或运行 ${selfCmd} rule list 看错误` };
  if (r.approvals === 'unreadable') {
    return { name, ok: false, detail: '批准记录读不了：内核不会启动，start 会把它改名留底再拒绝', fix: `放回能读的版本到 $E2K_HOME/approvals.json（内核自己的状态文件，不要手改），或确认后删掉它，再运行 ${selfCmd} start` };
  }
  // 批准记录不存在：有留底文件、或有 profile 登录过（登录时选的模式存在这个文件里，丢了），内核不会启动（R11）。fix 就是启动时给的那句。
  const lost = r.approvals === 'absent' ? absentApprovalsProblem(home) : null;
  if (lost !== null) {
    return { name, ok: false, detail: lost.kind === 'kept-aside' ? '批准记录不存在，但有留底的批准记录：内核不会启动' : '批准记录不存在，但有 profile 登录过：内核不会启动', fix: lost.message };
  }
  if (r.pending) return { name, ok: true, detail: `${r.file.rules.length} 条，有未批准的改动（${selfCmd} rule diff 查看）` };
  return { name, ok: true, detail: r.file.hash === null ? '没有规则' : `${r.file.rules.length} 条，已批准` };
}

// 批准框：只问 launchctl 当前在不在图形登录会话（Aqua）里，不弹框、不调 osascript。取不到、出错都当作弹不出（失败关闭方向：
// 告诉人需要批准的操作会返回 22）；这一项只是提示，ok 恒为 true，不让 doctor 的退出码变失败。
async function approvalDialogCheck(managerName: () => Promise<string | null>, selfCmd: string): Promise<Check> {
  const name = 'approval-dialog';
  let manager: string | null;
  try {
    manager = await managerName();
  } catch {
    manager = null;
  }
  if (manager === 'Aqua') return { name, ok: true, detail: '在图形登录会话里，批准框可以弹出' };
  return { name, ok: true, detail: '弹不出批准框，需要批准的操作会返回 22', fix: `在本机桌面的终端里运行 ${selfCmd} start（远程登录、后台任务里没有桌面）` };
}

// provider 只收 providers 里 id 的写法（小写字母、数字、连字符）：内核回的别的东西当作没报。
function reportedProvider(status: StatusResult): string | undefined {
  const p: unknown = (status.driver as { browser?: { provider?: unknown } } | undefined)?.browser?.provider;
  return typeof p === 'string' && /^[a-z0-9-]{1,32}$/.test(p) ? p : undefined;
}

// provider：内核在跑时它报的浏览器 provider（没报就是 undefined），没在跑是 null。
async function kernelChecks(home: Home, selfCmd: string): Promise<{ checks: Check[]; provider: string | undefined | null }> {
  let status: StatusResult;
  try {
    const r = await call(home, 'status', {});
    if (!r.ok) {
      return { checks: [{ name: 'kernel-running', ok: false, detail: r.error.message },
        { name: 'kernel-version', ok: true, detail: '内核状态读不到，跳过' }], provider: null };
    }
    status = r.result as StatusResult;
  } catch (e) {
    const running: Check = e instanceof E2kError && e.code === 'needs-human'
      ? { name: 'kernel-running', ok: false, detail: e.message, fix: `${selfCmd} start` }
      : failed('kernel-running', e);
    return { checks: [running, { name: 'kernel-version', ok: true, detail: '内核没在跑，跳过' }], provider: null };
  }
  return {
    checks: [
      { name: 'kernel-running', ok: true, detail: `pid ${status.pid}` },
      kernelVersionCheck(status, selfCmd),
    ],
    provider: reportedProvider(status),
  };
}

// 内核回的 build 形状不对（不是对象、features 不是整数、commit 既不是 null 也不是 12 位小写十六进制）就当它没有 build：只比版本号，不抛错。
function validBuild(v: unknown): StatusResult['build'] | null {
  if (typeof v !== 'object' || v === null) return null;
  const b = v as Record<string, unknown>;
  if (typeof b['features'] !== 'number' || !Number.isInteger(b['features'])) return null;
  if (b['commit'] !== null && (typeof b['commit'] !== 'string' || !/^[0-9a-f]{12}$/.test(b['commit']))) return null;
  return v as StatusResult['build'];
}

// 版本号不同就是不一致；内核报了 build 时再比协议功能数和提交号（旧内核没有 build，只比版本号）。
// 提交号只在两边都读得到时比：读不到（没有 .git）不算偏差。
function kernelVersionCheck(status: StatusResult, selfCmd: string): Check {
  const name = 'kernel-version';
  const mine = kernelVersion();
  const restart = `停掉内核后重新运行 ${selfCmd} start`;
  if (status.version !== mine) return { name, ok: false, detail: `内核 ${status.version}，CLI ${mine}`, fix: restart };
  const b = validBuild(status.build);
  if (b === null) return { name, ok: true, detail: status.version };
  if (b.features < PROTOCOL_FEATURES) {
    return { name, ok: false, detail: `内核比这个 CLI 旧（协议功能 ${b.features}，CLI ${PROTOCOL_FEATURES}）`, fix: restart };
  }
  if (b.features > PROTOCOL_FEATURES) {
    return { name, ok: false, detail: `内核比这个 CLI 新（协议功能 ${b.features}，CLI ${PROTOCOL_FEATURES}）`, fix: '换成和内核同一份代码的 CLI' };
  }
  const myCommit = readBuildInfo(repoRootDir()).commit;
  if (b.commit !== null && myCommit !== null && b.commit !== myCommit) {
    return { name, ok: false, detail: `内核提交 ${b.commit}，CLI 提交 ${myCommit}`, fix: restart };
  }
  return { name, ok: true, detail: status.version };
}

// selfCmd：这个 CLI 实际该怎么调用，写进 fix 里；managerName：取 launchctl managername 的办法，测试注入假的。
export async function runDoctor(home: Home, driver: Driver, selfCmd = 'e2k', managerName: () => Promise<string | null> = defaultManagerName): Promise<Check[]> {
  const dialog = await approvalDialogCheck(managerName, selfCmd);
  const own = await driver.selfCheck();
  const kernel = await kernelChecks(home, selfCmd);
  // 内核在跑就比内核实际用的浏览器；没在跑（或旧内核没报）比这个 CLI 自己的驱动，也就是人给 doctor 的 --browser。
  const provider = kernel.provider ?? driver.browser?.provider;
  return [
    nodeVersionCheck(),
    platformCheck(),
    homeCheck(home),
    socketCheck(home),
    ...profileChecks(home, provider, selfCmd),
    rulesCheck(home, selfCmd),
    dialog,
    ...own,
    ...kernel.checks,
  ];
}
