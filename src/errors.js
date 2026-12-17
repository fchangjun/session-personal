export class AppError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function publicError(error) {
  if (error instanceof AppError) return { code: error.code, message: error.message };
  // Never serialize upstream errors: they can contain URLs and credentials.
  return { code: 'INTERNAL_ERROR', message: '操作未完成，请关闭本次会话后重试。' };
}
