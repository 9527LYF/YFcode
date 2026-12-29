import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChatRequest, ModelGateway, ModelStreamEvent } from "../src/index.js";

export type ScriptedResponse =
  | ModelStreamEvent[]
  | Error
  | ((request: ChatRequest) => AsyncIterable<ModelStreamEvent>);

/** Deterministic in-memory ModelGateway for AgentLoop tests. */
export class ScriptedGateway implements ModelGateway {
  readonly provider = "fake";
  readonly requests: ChatRequest[] = [];
  readonly #script: ScriptedResponse[];

  constructor(script: ScriptedResponse[]) {
    this.#script = [...script];
  }

  get remaining(): number {
    return this.#script.length;
  }

  async *stream(request: ChatRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const next = this.#script.shift();
    if (next === undefined) throw new Error("ScriptedGateway: no more scripted responses");
    if (next instanceof Error) throw next;
    if (typeof next === "function") {
      yield* next(request);
      return;
    }
    for (const event of next) yield event;
  }
}

export function makeTempDir(prefix = "yf-engine-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export type { ModelGateway };
