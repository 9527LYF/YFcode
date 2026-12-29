export type YfErrorCode =
  | "CONFIG_ERROR"
  | "USAGE_ERROR"
  | "RUNTIME_ERROR"
  | "NOT_FOUND"
  | "IO_ERROR"
  | "LEDGER_ERROR"
  | "ARTIFACT_ERROR";

export interface YfErrorOptions {
  code?: YfErrorCode;
  hint?: string;
  exitCode?: number;
  cause?: unknown;
}

/** Base class for errors that should be shown to the user without a stack trace. */
export class YfError extends Error {
  override readonly name: string = "YfError";
  readonly code: YfErrorCode;
  readonly hint?: string;
  readonly exitCode: number;

  constructor(message: string, options: YfErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = options.code ?? "RUNTIME_ERROR";
    this.hint = options.hint;
    this.exitCode = options.exitCode ?? 1;
  }
}

/** Bad or missing configuration → exit code 2. */
export class ConfigError extends YfError {
  override readonly name = "ConfigError";

  constructor(message: string, options: Omit<YfErrorOptions, "code" | "exitCode"> = {}) {
    super(message, { ...options, code: "CONFIG_ERROR", exitCode: 2 });
  }
}

/** Bad CLI invocation → exit code 2. */
export class UsageError extends YfError {
  override readonly name = "UsageError";

  constructor(message: string, options: Omit<YfErrorOptions, "code" | "exitCode"> = {}) {
    super(message, { ...options, code: "USAGE_ERROR", exitCode: 2 });
  }
}

/** Operational failure → exit code 1. */
export class RuntimeError extends YfError {
  override readonly name = "RuntimeError";

  constructor(message: string, options: Omit<YfErrorOptions, "code" | "exitCode"> = {}) {
    super(message, { ...options, code: "RUNTIME_ERROR", exitCode: 1 });
  }
}

export interface ValidationIssueLike {
  path: ReadonlyArray<PropertyKey>;
  message: string;
}

export function formatValidationIssues(issues: ReadonlyArray<ValidationIssueLike>): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return `${path.length > 0 ? path : "(root)"}: ${issue.message}`;
    })
    .join("; ");
}
