# e2e-kernel

[English](README.md) | **简体中文**

一个本机常驻的内核加一个 `e2k` 命令行，让 AI agent 在真实浏览器里做 e2e 验证。内核持有一个 Chromium（缺省有头），让会话跨多次 CLI 调用保持，记下 agent 做了什么、页面做了什么，最后写一份给人看的报告。

它不调用模型、不输入密码、不解验证码：**人来登录，agent 来验证。**

- **真实的浏览器**：由 Playwright 驱动的 Chromium，缺省有头，每个登录 profile 一个浏览器。人可以用 `start --headless` 起无头内核，只重放不需登录、不需批准的用例。
- **你说只读就只读**：`rules.json` 把主机标成只读，在那里的写请求被拦下并记录。
- **例外由人批准**：规则改动和声明要放行的写，都要等人在原生弹框里点一下。没有 `approve` 命令。
- **要紧的域名可以设成不允许**：标成 `deny` 的主机（写在 `rules.json` 里，或人在新主机上第一次 `login` 时选），agent 不能自己打开，每次运行都要人批准（见 [Deny mode](docs/reference.md#deny-mode)）。
- **存成用例，重跑**：`save-case` 把已 close 的会话导出成可重放的用例文件，`run` 不需要 agent 在场就能重跑（见 [Cases](docs/reference.md#cases)）。
- **MCP 外壳**：`e2k mcp` 经标准输入输出提供同样的命令，给偏好 MCP 的 agent 用；没有登录、改规则和批准类工具（见 [MCP shell](docs/reference.md#mcp-shell)）。
- **按需录制**：`open --record` 把会话录成视频和 trace，每次录制都要人批准（见 [Recording](docs/reference.md#recording)）。
- **给人看的报告**：每个会话结束时生成 `report.html` 和 `result.json`，已脱敏。

如果你是 AI agent，先读 [docs/agent-guide.md](docs/agent-guide.md)。完整参考见 [docs/reference.md](docs/reference.md)（英文）。

![e2k 架构：agent → e2k CLI → 常驻内核 → 每个 profile 一个 Chrome；人负责登录和批准；每个会话结束时生成报告](docs/img/zh/architecture.svg)

## 快速上手

需要 macOS 图形登录会话（浏览器缺省有头；`start --headless` 只用于不需登录、不需批准的用例）和 Node >= 24.12。浏览器缺省是 Playwright 自带的 Chromium；人启动内核时可以用 `--browser ego-lite` 或 `--browser-path <路径>` 换成另一个 Chromium 内核浏览器（见 [docs/reference.md](docs/reference.md)）。

```sh
npm install                     # 会经 prepare 脚本顺带构建 dist/
npx playwright install chromium
node bin/e2k.js start           # 内核在前台运行；Ctrl-C 停止
```

在另一个终端（或由 agent）运行：

```sh
node bin/e2k.js open http://localhost:3000/ --name smoke
node bin/e2k.js step s-1a2b3c '[{"op":"click","target":"e7"},{"op":"assert","kind":"text","target":"#status","cmp":"eq","expected":"Saved"}]'
node bin/e2k.js close s-1a2b3c --verdict pass --because "the item list grew by one"
```

`open` 返回会话 id 和带引用（`e7`）的第一份快照；`step` 执行一批 JSON 操作，一次最多 50 个；`close` 把报告写到 `~/.e2e-kernel/runs/` 下。人用 `node bin/e2k.js login <url>` 登录。其他命令：`save-case`、`run`、`mcp`、`status`、`doctor`、`rule list`、`rule diff`、`help`。`npm link` 之后可以直接写 `e2k <命令>`；改了源码要跑 `npm run build`。

## 只读模式与人工批准

![被拦的写用 step --allow 声明，命令以 21 退出，人点「放行」后原样重跑就能通过；rules.json 改动在 open 和 login 时走同样的流程](docs/img/zh/approval-flow.svg)

`open --readonly` 强制只读，或规则把会话所在主机标成 `readonly` 时，会话就是只读的。只有读请求能过（GET、HEAD、OPTIONS、严格的 GraphQL query），其余一律以 403 拦下并记录。验证确实需要一次写时，agent 用 `step --allow` 声明，由人批准。`rules.json` 改了也要人批准才生效。详见 [Read-only mode](docs/reference.md#read-only-mode)、[Allowing writes](docs/reference.md#allowing-writes-on-read-only-hosts)、[Domain rules](docs/reference.md#domain-rules)。

## 不允许模式

规则写成 `deny`（`{"match": "admin.example.com", "mode": "deny"}`），或人在没有规则覆盖的主机上第一次 `login` 时在两步弹框里选「不允许」，这个主机就是不允许的。打开它、在它上面登录、借用含它的组、声明要往它写，每次运行都要等人在弹框里点一下；批准 5 分钟内没用掉就作废，都不会被记住。没批准时，跳进这个主机的导航会被中止，发往它的请求回 403。覆盖不到的：WebSocket 和重定向的后续跳（Playwright 只路由首跳），所以它防的是走偏的 agent，不是沙箱。详见 [Deny mode](docs/reference.md#deny-mode)、[Known gaps](docs/reference.md#known-m1-gaps)。

## 用例与 MCP 外壳

```sh
node bin/e2k.js save-case s-1a2b3c --out ~/cases/smoke.json   # close 之后；不能重放的步骤会标成跳过
node bin/e2k.js run ~/cases/smoke.json                         # 重放，不需要 agent，写一份新报告
claude mcp add e2k -- node <repo>/bin/e2k.js mcp               # 或让任何 MCP 客户端运行 `node <repo>/bin/e2k.js mcp`
```

用例文件包含起始地址、profile、视口、可重放的步骤和放行声明；它带站点信息，存到本仓库以外。MCP 外壳提供 `open`、`step`、`close`、`run`、`save_case`、`status`、`doctor`、`rule_list`；登录、改规则、批准仍由人来做。详见 [Cases](docs/reference.md#cases)、[MCP shell](docs/reference.md#mcp-shell)。

## 域名组与 profile

![rules.json 的组把主机映射到各自的浏览器 profile；slot 为同一个组再开一个浏览器；同时最多 4 个浏览器；跳进别的组会被拒绝](docs/img/zh/groups-profiles.svg)

`rules.json` 里的组让它的主机用自己的浏览器 profile（独立的 cookie 和登录），两个账号永远不共用一个浏览器。可选的身份探针检查页面上显示的是不是预期的租户。详见 [Profiles](docs/reference.md#profiles)、[Identity probe](docs/reference.md#identity-probe)。

## 退出码

![退出码：0 正常，10 断言不符，11 动作失败或操作没执行，20 登录墙，21 等人在弹框里批准，22 需要人处理，2 用法错误，1 内部错误](docs/img/zh/exit-codes.svg)

完整表格见 [Exit codes](docs/reference.md#exit-codes)。

## 安全要点

内核从不输入密码（`fill` 拒绝往类密码字段里填），在输出和报告里脱敏 token、邮箱地址和凭据，也不开调试端口。它防的是会跑偏、点错、走捷径的 agent，不防蓄意作恶的 agent。不要让 agent 改 `rules.json` 或 `approvals.json`，也不要用任何自动化去点批准弹框。详见 [Safety](docs/reference.md#safety)、[Threat model](docs/reference.md#threat-model)、[Known M1 gaps](docs/reference.md#known-m1-gaps)。

## 状态与文档

状态：M4，进行中（内核、CLI、只读模式、人工批准、域名组和 profile、身份探针、开会话不抢前台、`deny` 模式、`save-case` / `run`、MCP 外壳、`start --headless`、人选的另一个 Chromium 内核浏览器、`open --record`）。让 Claude Code 和 Codex CLI 真实地通过 MCP 外壳各跑一遍还是人工验收的一步；见 [MCP shell](docs/reference.md#mcp-shell) 和 [Not in this version](docs/reference.md#not-in-this-version)。

| 文档 | 内容 |
|---|---|
| [docs/agent-guide.md](docs/agent-guide.md) | 给 agent 的短说明：命令、字段、退出码 |
| [docs/reference.md](docs/reference.md) | 完整参考（英文）：所有命令、操作、规则、批准、安全边界和已知限制 |
| [docs/design.md](docs/design.md) | 设计与里程碑 |
| [docs/rules.example.json](docs/rules.example.json) | 一份用到所有键的 `rules.json` 示例（只用示例主机） |
| [docs/m0-findings.md](docs/m0-findings.md) | 设计背后的实测数据 |

CLI 提示、文本输出和 `report.html` 是中文；字段名、op 名、`--json` 输出和退出码与语言无关。

## 开发

```sh
npm run check         # 快，不开浏览器：类型检查、单元和内核测试、公开仓库扫描
npm run check:all     # check 之后再跑真实 Chromium 的测试（test:browser、test:e2e）；提 PR 前跑
npm run test:browser  # 在真实 Chromium 里跑驱动测试（缺省无头，窗口不会弹到最前面）
npm run test:e2e      # 先构建，再在本地 fixture 上做端到端验收（同上）
E2K_TEST_HEADED=1 npm run test:browser   # 想看浏览器：有头，和内核缺省的运行方式一样
npm run m0            # 路由覆盖和 worker 探针；结果见 docs/m0-findings.md
```

`npm run check:public`（`check` 的一部分）读一份放在仓库外的词表（设 `E2K_PUBLICITY_WORDS`；默认 `~/.config/e2e-kernel/publicity-words.txt`），并要求仓库级的 `user.name` 和 `user.email`；缺了就以 2 退出，`check` 也一样。只跑测试用 `npm run typecheck && npm test`。

`docs/img/` 下的图是纯 SVG 文件，带亮色和暗色两套配色。

许可：MIT。
