/** Every status, `type` and `code` the data plane can return, in one place. */
export const ERRORS = {
  invalid_request: { status: 400, type: 'invalid_request_error' },
  blocked_topic: { status: 400, type: 'invalid_request_error' },
  missing_prompt_variables: { status: 400, type: 'invalid_request_error' },
  unsupported_parameter: { status: 400, type: 'invalid_request_error' },
  unknown_chaos_provider: { status: 400, type: 'invalid_request_error' },
  system_message_not_allowed: { status: 400, type: 'invalid_request_error' },
  invalid_api_key: { status: 401, type: 'authentication_error' },
  forbidden: { status: 403, type: 'permission_error' },
  not_found: { status: 404, type: 'invalid_request_error' },
  prompt_not_found: { status: 404, type: 'invalid_request_error' },
  prompt_version_revoked: { status: 409, type: 'invalid_request_error' },
  conflict: { status: 409, type: 'invalid_request_error' },
  request_too_large: { status: 413, type: 'invalid_request_error' },
  rate_limit_exceeded: { status: 429, type: 'rate_limit_exceeded' },
  budget_exceeded: { status: 429, type: 'budget_exceeded' },
  internal_error: { status: 500, type: 'server_error' },
  invalid_model_output: { status: 502, type: 'server_error' },
  upstream_error: { status: 502, type: 'server_error' },
  overloaded: { status: 503, type: 'server_error' },
  all_providers_unavailable: { status: 503, type: 'server_error' },
  service_unavailable: { status: 503, type: 'server_error' },
  upstream_timeout: { status: 504, type: 'server_error' },
} as const satisfies Record<string, { status: number; type: string }>;

export type ErrorCode = keyof typeof ERRORS;

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly param: string | null;
  /** Whole seconds, sent as `Retry-After`. */
  readonly retryAfterS: number | undefined;
  /** Extra fields placed inside the `error` object, e.g. `live_version`. */
  readonly extra: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    opts: { param?: string; retryAfterS?: number; extra?: Record<string, unknown>; status?: number } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = opts.status ?? ERRORS[code].status;
    this.param = opts.param ?? null;
    this.retryAfterS =
      opts.retryAfterS === undefined ? undefined : Math.max(1, Math.ceil(opts.retryAfterS));
    this.extra = opts.extra ?? {};
  }

  /** The trace id goes into the body too: people paste the error, not the headers. */
  toBody(traceId?: string): { error: Record<string, unknown> } {
    return {
      error: {
        message: this.message,
        type: ERRORS[this.code].type,
        param: this.param,
        code: this.code,
        ...this.extra,
        ...(traceId ? { trace_id: traceId } : {}),
      },
    };
  }
}
