// 自优化（insights）：e2k 在本地从自己的使用情况里找「用得不顺」的信号，规则式分析，只给建议。
// 边界（docs/reference.md「Usage insights」）：不联网、不调模型、不上传；输出不进放行、拦截、批准、规则的任何判定；出错一律吞掉，不改任何命令的退出码。

// 一条建议。字段名避开脱敏意义上的敏感键（名字里不能带 auth、token、key 一类的片段），否则落盘脱敏会把整个值换掉。
// evidence：只放整数和固定枚举字符串（规则 id、op 名、拦截原因）；会话级的 text 里可以有已脱敏的主机名（result.json 本来就有）。
// impact：粗略的影响大小（浪费的秒数或次数），只用来排序，没有精确含义。doc：文档锚点，写成「文件#标题」，标题必须真的在文档里。
export type Audience = 'agent' | 'maintainer';
export interface Insight {
  id: string; audience: Audience; impact: number; evidence: Record<string, number | string>; text: string; doc: string;
}

// 环境变量 E2K_INSIGHTS=off 关闭：不写事件文件，也不在输出里加建议。只有这个值关；没设或别的值都是开。
export function insightsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.E2K_INSIGHTS !== 'off';
}
