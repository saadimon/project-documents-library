import type { ContentfulStatusCode } from "hono/utils/http-status";

/** An error that maps directly onto an HTTP response: { error: { code, message } }. */
export class AppError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new AppError(400, "bad_request", message, details);
export const unauthorized = (message = "Authentication required") =>
  new AppError(401, "unauthorized", message);
export const forbidden = (message = "You do not have permission to do that") =>
  new AppError(403, "forbidden", message);
export const notFound = (what = "Resource") => new AppError(404, "not_found", `${what} not found`);
export const conflict = (message: string) => new AppError(409, "conflict", message);
export const tooLarge = (message: string) => new AppError(413, "payload_too_large", message);
export const tooManyRequests = (message = "Too many attempts, try again later") =>
  new AppError(429, "rate_limited", message);
