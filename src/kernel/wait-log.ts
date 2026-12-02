// 等批日志折叠（R26）：人还没点的框会被调用方每隔几秒原样重试一遍，每次都是一个新的协议请求 id。
// 按待批 id（a-xxxxxx）折叠：同一个 id 只在第一次和距上一行满 FOLD_MS 时记一行，行尾带 x<自上一行以来的次数>。
export const FOLD_MS = 30_000;

export class WaitLogFolder {
  private readonly seen = new Map<string, { at: number; n: number }>();
  private readonly now: () => number;
  private readonly live: () => string[];

  // live：此刻还在等的待批 id（approvals.pending()）；每次先清掉已不在的折叠状态，条目删掉后 id 可能被重新发号，要从新的第一行开始。
  constructor(now: () => number, live: () => string[]) {
    this.now = now;
    this.live = live;
  }

  // 返回这次该写的日志行，要折叠掉就返回 null。
  line(approvalId: string, base: string): string | null {
    const alive = new Set(this.live());
    for (const id of [...this.seen.keys()]) if (!alive.has(id)) this.seen.delete(id);
    const t = this.now();
    const have = this.seen.get(approvalId);
    if (have === undefined) {
      this.seen.set(approvalId, { at: t, n: 0 });
      return base;
    }
    have.n++;
    if (t - have.at < FOLD_MS) return null;
    const out = `${base} x${have.n}`;
    have.at = t;
    have.n = 0;
    return out;
  }
}
