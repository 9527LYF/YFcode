import { YfError } from "@yfcode/core";

export type ModelErrorKind = "auth" | "rate_limit" | "quota" | "network" | "model_error" | "protocol" | "aborted";

export interface ModelErrorOptions {
  retryable?: boolean;
  statusCode?: number;
  cause?: unknown;
  hint?: string;
}

/** Normalized error raised by a `ModelGateway` implementation. */
export class ModelError extends YfError {
  override readonly name = "ModelError";
  readonly kind: ModelErrorKind;
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(kind: ModelErrorKind, message: string, options: ModelErrorOptions = {}) {
    super(message, { code: "RUNTIME_ERROR", exitCode: 1, cause: options.cause, hint: options.hint });
    this.kind = kind;
    this.retryable = options.retryable ?? false;
    this.statusCode = options.statusCode;
  }
}

export class PathOutsideError extends Error {
  override readonly name = "PathOutsideError";
}
