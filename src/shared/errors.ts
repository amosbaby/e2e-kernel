export const ERROR_CODES = ['usage', 'not-found', 'busy', 'action-failed', 'internal', 'needs-human', 'wait-login', 'wait-approval'] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

// 内核和 CLI 共用的错误：code 决定退出码，next 是给调用方的下一步建议（可选）。
export class E2kError extends Error {
  code: ErrorCode;
  next?: string;
  approvalId?: string;   // 只给内核日志折叠用（R26）：不进协议回应

  constructor(code: ErrorCode, message: string, next?: string) {
    super(message);
    this.name = 'E2kError';
    this.code = code;
    if (next !== undefined) this.next = next;
  }
}
