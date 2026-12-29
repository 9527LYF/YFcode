import { createInterface, type Interface } from "node:readline";

export interface LinePrompter {
  question(prompt: string): Promise<string | null>;
  close(): void;
}

/** Single readline interface shared by the REPL prompt and approval prompts. */
export class TerminalPrompter implements LinePrompter {
  readonly #rl: Interface;

  constructor() {
    this.#rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY),
    });
  }

  question(prompt: string): Promise<string | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: string | null): void => {
        if (settled) return;
        settled = true;
        this.#rl.off("close", onClose);
        resolve(value);
      };
      const onClose = (): void => finish(null);
      this.#rl.once("close", onClose);
      this.#rl.question(prompt, (answer) => finish(answer));
    });
  }

  close(): void {
    this.#rl.close();
  }
}
