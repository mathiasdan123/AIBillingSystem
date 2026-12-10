/**
 * The only parts of a failure that go to the log: a numeric status and a code
 * taken from a fixed list. The error object, its message and anything nested
 * in it are never read out, so nothing a caller submitted or an upstream
 * service echoed back can reach the log through here. Pair with a fixed,
 * locally written summary string.
 */
export interface SafeErrorFields {
  status?: number;
  code: string;
}

/** A code that is not on the list is logged as this, never as itself. */
export const UNLISTED_ERROR_CODE = 'unlisted';

const ALLOWED_CODES = new Set<string>([
  // JavaScript and fetch error names
  'Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError',
  'AbortError', 'TimeoutError', 'SoapAiOutputError',
  // Network
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND',
  'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  // AI client error names
  'APIError', 'APIConnectionError', 'APIConnectionTimeoutError', 'APIUserAbortError',
  'BadRequestError', 'AuthenticationError', 'PermissionDeniedError', 'NotFoundError',
  'ConflictError', 'UnprocessableEntityError', 'RateLimitError', 'InternalServerError',
  // AI service error types
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
  'request_too_large', 'rate_limit_error', 'api_error', 'overloaded_error', 'timeout_error',
  // AWS client error names
  'ThrottlingException', 'ValidationException', 'AccessDeniedException',
  'ModelTimeoutException', 'ServiceUnavailableException', 'InternalServerException',
]);

function asCode(value: unknown): string | undefined {
  return typeof value === 'string' && ALLOWED_CODES.has(value) ? value : undefined;
}

function asStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

export function safeErrorFields(error: unknown, httpStatus?: number): SafeErrorFields {
  const e = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  return {
    status: asStatus(httpStatus) ?? asStatus(e.status) ?? asStatus(e.statusCode),
    code: asCode(e.code) ?? asCode(e.name) ?? UNLISTED_ERROR_CODE,
  };
}
