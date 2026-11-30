#!/usr/bin/env node
// MCP 验收（v1 的 G2）：让真的 Claude Code 通过 `e2k mcp` 走一遍 open → step → close → save_case → run，
// 对本机默认模式的页面，不弹框；脚本再从落盘的记录和本机服务器收到的请求独立核对结果。
// 要求：已 `npm run build`；本机有 `claude`；会用你登录的账号跑一次真实的 agent 对话（有费用）。
// 用法：node scripts/mcp-acceptance.mjs        （CLAUDE_BIN 可指定 claude 的路径）
// Codex CLI 还没覆盖：本机没装就没法自动化，配置方法见 docs/reference.md 的 MCP shell。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, openSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLAUDE = process.env.CLAUDE_BIN ?? 'claude';
const home = mkdtempSync(join(tmpdir(), 'e2k-acc-'));
const work = mkdtempSync(join(tmpdir(), 'e2k-acc-work-'));
const env = { ...process.env, E2K_HOME: join(home, 'home') };
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok }); console.log(`${ok ? '通过' : '失败'}  ${name}${ok || detail === '' ? '' : `：${detail}`}`); };

// 不能用 spawnSync：本进程里还有本机页面的服务器，同步等子进程会把它冻住，页面就打不开。
function run(cmd, args, o) {
  return new Promise((done) => {
    const c = spawn(cmd, args, { ...o, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), o.timeout);
    c.on('close', (status) => { clearTimeout(t); done({ status, stdout, stderr }); });
  });
}

const posts = [];
const server = createServer((req, res) => {
  if (req.method === 'POST') { posts.push(req.url); res.writeHead(204).end(); return; }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end('<!doctype html><title>acceptance</title><h1>Items</h1><button id="add">Add item</button><p id="status">Idle</p>'
    + '<script>document.getElementById("add").onclick=()=>{document.getElementById("status").textContent="Added";fetch("/api/items",{method:"POST",body:"{}"});};</script>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

let kernel = null;
try {
  if (!existsSync(join(REPO, 'dist'))) throw new Error('先运行 npm run build');
  kernel = spawn('node', [join(REPO, 'bin/e2k.js'), 'start'], { env, cwd: REPO, stdio: ['ignore', openSync(join(work, 'kernel.log'), 'w'), openSync(join(work, 'kernel.log'), 'a')] });
  for (let i = 0; i < 100 && !existsSync(join(env.E2K_HOME, 'kernel.sock')); i++) await sleep(200);
  check('内核起来了', existsSync(join(env.E2K_HOME, 'kernel.sock')));

  const mcpConfig = join(work, 'mcp.json');
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { e2k: { command: 'node', args: [join(REPO, 'bin/e2k.js'), 'mcp'], env: { E2K_HOME: env.E2K_HOME } } } }));
  const caseFile = join(work, 'case.json');
  const prompt = [
    `只用 e2k 的 MCP 工具（open、step、close、save_case、run）完成下面的事，不要用别的工具：`,
    `1. open 打开 ${url}，会话名 acceptance。`,
    `2. step：点「Add item」按钮，再断言 #status 的文字包含 Added。`,
    `3. close，verdict 用 pass，because 写 acceptance。`,
    `4. save_case 把这个会话存成 ${caseFile}。`,
    `5. run 重放 ${caseFile}。`,
    `最后一行只写 DONE 加上 run 的 exit 值，例如 DONE 0。某一步失败就写 FAILED 加原因，不要重试超过两次。`,
  ].join('\n');
  console.log('让 Claude Code 跑一遍（约一两分钟）…');
  const agent = await run(CLAUDE, ['-p', prompt, '--mcp-config', mcpConfig, '--strict-mcp-config', '--allowedTools', 'mcp__e2k', '--output-format', 'json', '--max-turns', '30'],
    { cwd: work, env, timeout: 600_000 });
  writeFileSync(join(work, 'agent.out'), `${agent.stdout}\n${agent.stderr}`);
  let final = '';
  try { final = String(JSON.parse(agent.stdout).result ?? ''); } catch { /* 输出不是 JSON：下面的检查会红 */ }
  check('agent 正常结束', agent.status === 0, `退出码 ${agent.status}，输出在 ${join(work, 'agent.out')}`);
  check('agent 报告 DONE 0', /DONE\s+0/.test(final), final.slice(-200));

  const runsDir = join(env.E2K_HOME, 'runs');
  const results = existsSync(runsDir) ? readdirSync(runsDir, { recursive: true }).filter((f) => String(f).endsWith('result.json')) : [];
  const parsed = results.map((f) => JSON.parse(readFileSync(join(runsDir, String(f)), 'utf8')));
  // agent 自己 close 的那条（verdict 带 because），不是后来 run 重放产生的那条。
  const first = parsed.find((r) => r.name === 'acceptance' && r.verdict?.because === 'acceptance');
  check('落盘了 agent 关闭的会话记录，verdict 是 pass', first !== undefined && first.verdict.value === 'pass', JSON.stringify(parsed.map((r) => [r.name, r.verdict])));
  check('记录里点击和断言都成功', first !== undefined && first.actions.length >= 2 && first.actions.every((a) => a.outcome === 'ok' || a.outcome === 'match'), first === undefined ? '' : JSON.stringify(first.actions.map((a) => [a.op.op, a.outcome])));
  check('页面的 POST 真的发出去了（默认模式放行）', posts.includes('/api/items'));
  check('用例文件存在', existsSync(caseFile));

  if (existsSync(caseFile)) {
    const replay = await run('node', [join(REPO, 'bin/e2k.js'), 'run', caseFile], { cwd: REPO, env, timeout: 180_000 });
    check('脚本自己重放这份用例，退出码 0', replay.status === 0, `${replay.status} ${replay.stdout.slice(-200)}`);
  }
} catch (e) {
  check('脚本没有出错', false, String(e instanceof Error ? e.message : e));
} finally {
  if (kernel !== null) { kernel.kill('SIGTERM'); await sleep(1500); }
  server.close();
  const failed = checks.filter((c) => !c.ok).length;
  if (failed === 0) { rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
  else console.log(`保留现场：${work}（agent.out、kernel.log）和 ${home}`);
  console.log(failed === 0 ? '验收通过' : `验收未通过：${failed} 项失败`);
  process.exitCode = failed === 0 ? 0 : 1;
}
