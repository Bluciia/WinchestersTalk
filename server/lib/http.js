// 基础工具（平台无关）
export class ChatError extends Error {
  constructor(message, { status = 500, code = 'error', retryable = false } = {}) {
    super(message);
    this.name = 'ChatError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
