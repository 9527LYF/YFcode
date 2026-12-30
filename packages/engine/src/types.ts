import type { ArtifactStore, SessionLog } from "@yfcode/core";
import type { z } from "zod";

// ---------------------------------------------------------------------------
// Model gateway types
// ---------------------------------------------------------------------------

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface ToolCallResult {
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

export type ModelMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; reasoning?: string; toolCalls?: ModelToolCall[] }
  | { role: "tool"; results: ToolCallResult[] };

export type ModelStreamEvent =
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "tool-call"; id: string; name: string; arguments: unknown }
  | { type: "usage"; inputTokens?: number; outputTokens?: number }
  | { type: "finish"; reason: string };

export interface ModelToolSchema {
  name: string;
  description: string;
  inputSchema: z.ZodType;
}

export interface ChatRequest {
  model: string;
  messages: readonly ModelMessage[];
  tools: readonly ModelToolSchema[];
  signal?: AbortSignal;
  maxOutputTokens?: number;
  /** Stable id sent as `x-opencode-session` so OpenCode Go can route and cache the conversation. */
  sessionAffinity?: string;
}

export interface ModelGateway {
  readonly provider: string;
  stream(request: ChatRequest): AsyncIterable<ModelStreamEvent>;
}

// ---------------------------------------------------------------------------
// Tools and policy types
// ---------------------------------------------------------------------------

export type ToolRisk = "read" | "write" | "exec" | "orchestrate";

export interface ToolContext {
  workingDir: string;
  workspaceRoot: string;
  artifacts?: ArtifactStore;
  signal?: AbortSignal;
}

export interface ToolExecutionResult {
  content: string;
  isError?: boolean;
  artifactRef?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  risk: ToolRisk;
  getTargetPath?: (args: Record<string, unknown>) => string | undefined;
  getCommand?: (args: Record<string, unknown>) => string | undefined;
  execute(args: unknown, ctx: ToolContext): Promise<ToolExecutionResult> | ToolExecutionResult;
}

export type ApprovalResponse = "allow_once" | "allow_session" | "deny";

export interface ApprovalRequest {
  toolName: string;
  command?: string;
  targetPath?: string;
  reason: string;
  danger: boolean;
  cacheKey?: string;
}

export type Approver = (request: ApprovalRequest) => Promise<ApprovalResponse>;

export type PolicyResult =
  | { action: "allow"; reason: string }
  | { action: "deny"; reason: string }
  | {
      action: "ask";
      reason: string;
      danger: boolean;
      command?: string;
      targetPath?: string;
      cacheKey?: string;
    };

// ---------------------------------------------------------------------------
// Agent loop types
// ---------------------------------------------------------------------------

export interface AgentObserver {
  onTextDelta?(delta: string): void;
  onReasoningDelta?(delta: string): void;
  onToolStarted?(call: ModelToolCall): void;
  onToolFinished?(info: { toolCallId: string; toolName: string; isError: boolean; preview: string; durationMs: number }): void;
  onToolDenied?(info: { toolName: string; reason: string }): void;
  onToolRejected?(info: { toolName: string; reason: string }): void;
}

export type TurnStatus = "completed" | "max_steps" | "cancelled" | "error";

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface TurnResult {
  status: TurnStatus;
  /** Text produced by assistant messages in this turn (concatenated across steps). */
  text: string;
  steps: number;
  usage: TurnUsage;
  error?: string;
}

export interface AgentLoopOptions {
  gateway: ModelGateway;
  model: string;
  systemPrompt: string;
  tools: ToolDefinition[];
  policy: import("./policy.js").ToolPolicy;
  workingDir: string;
  workspaceRoot?: string;
  approver?: Approver;
  sessionLog?: SessionLog;
  artifacts?: ArtifactStore;
  observer?: AgentObserver;
  maxSteps?: number;
  /** Longest tool result content kept for the model before it is truncated + stored as artifact. */
  maxToolContentChars?: number;
  maxOutputTokens?: number;
  /** Stable conversation id for provider session routing; generated automatically when omitted. */
  sessionAffinity?: string;
  /** Restored transcript (including the leading system message) for resumed sessions. */
  initialMessages?: ModelMessage[];
}
