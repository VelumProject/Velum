/** Errors rendered in the OpenAI error envelope: { error: { message, type, param, code } }. */
export type OpenAiErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'insufficient_quota'
  | 'server_error'
  | 'service_unavailable';

export interface OpenAiErrorBody {
  error: { message: string; type: OpenAiErrorType; param: string | null; code: string | null };
}

export class AppError extends Error {
  override name = 'AppError';
  readonly status: number;
  readonly type: OpenAiErrorType;
  readonly code: string | null;
  readonly param: string | null;

  constructor(opts: { status: number; type: OpenAiErrorType; message: string; code?: string; param?: string }) {
    super(opts.message);
    this.status = opts.status;
    this.type = opts.type;
    this.code = opts.code ?? null;
    this.param = opts.param ?? null;
  }

  toJSON(): OpenAiErrorBody {
    return { error: { message: this.message, type: this.type, param: this.param, code: this.code } };
  }
}

export const Errors = {
  badRequest: (message: string, param?: string) =>
    new AppError({ status: 400, type: 'invalid_request_error', message, ...(param ? { param } : {}) }),
  unauthorized: (message = 'Invalid authentication') =>
    new AppError({ status: 401, type: 'authentication_error', message, code: 'invalid_api_key' }),
  forbidden: (message = 'Forbidden') => new AppError({ status: 403, type: 'permission_error', message }),
  notFound: (message = 'Not found') => new AppError({ status: 404, type: 'not_found_error', message }),
  insufficientFunds: (message = 'Insufficient balance') =>
    new AppError({ status: 402, type: 'insufficient_quota', message, code: 'insufficient_balance' }),
  rateLimited: (message = 'Rate limit exceeded') =>
    new AppError({ status: 429, type: 'rate_limit_error', message, code: 'rate_limited' }),
  notImplemented: (message = 'Not implemented yet') =>
    new AppError({ status: 501, type: 'server_error', message, code: 'not_implemented' }),
  internal: (message = 'Internal error') => new AppError({ status: 500, type: 'server_error', message }),
};

export function toOpenAiError(err: unknown): { status: number; body: OpenAiErrorBody } {
  if (err instanceof AppError) return { status: err.status, body: err.toJSON() };
  // Never leak internal messages.
  return { status: 500, body: Errors.internal().toJSON() };
}
