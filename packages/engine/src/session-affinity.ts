import { randomBytes } from "node:crypto";

const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

let lastTimestamp = 0;
let lastTime = 0;
let counter = 0;

/**
 * Mints a stable-per-conversation session id in OpenCode's `ses_<26 chars>` format.
 * OpenCode Go routes requests (and provider prompt caches) by the `x-opencode-session` header.
 */
export function createSessionAffinity(timestamp = Date.now()): string {
  if (timestamp < lastTimestamp || timestamp > lastTime) {
    lastTime = timestamp;
    counter = 0;
  }
  lastTimestamp = timestamp;
  if (counter === 0xfff) {
    lastTime += 1;
    counter = 0;
  }
  counter += 1;

  const current = BigInt(lastTime) * 0x1000n + BigInt(counter);
  const descending = ~current;
  let time = "";
  for (let index = 0; index < 6; index++) {
    const byte = Number((descending >> BigInt(40 - 8 * index)) & 0xffn);
    time += byte.toString(16).padStart(2, "0");
  }
  const random = randomBytes(14);
  let suffix = "";
  for (const byte of random) suffix += CHARS[byte % CHARS.length];
  return `ses_${time}${suffix}`;
}
