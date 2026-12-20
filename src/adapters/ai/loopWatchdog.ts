/**
 * Spots a model stuck in a repetition loop while it streams, so the call can
 * be aborted instead of filling an open-ended array until the context runs out
 * (Gemma under vLLM/llama.cpp guided decoding: the same item, or a run of
 * whitespace the grammar allows between tokens, forever). No arbitrary
 * `maxItems` on open lists: the loop is caught by its shape instead.
 */
export type LoopDetected = { kind: "whitespace" | "repeat"; snippet: string };

export const LOOP_LIMITS = {
  /** Consecutive whitespace chars; pretty-printed JSON indents far less. A periodic run trips the repeat check first. */
  whitespace: 128,
  /** Shortest repeating unit counted; shorter repeats ("Normal. Normal.") are prose. */
  minPeriod: 32,
  /** Back-to-back copies of the unit. */
  repeats: 3,
  /** Chars kept for the repeat check; caps the longest unit at window / repeats. */
  window: 2000,
};

export function createLoopWatchdog(limits = LOOP_LIMITS) {
  let buffer = "";
  let blank = 0;
  return {
    feed(chunk: string): LoopDetected | null {
      for (const c of chunk) blank = /\s/.test(c) ? blank + 1 : 0;
      buffer = (buffer + chunk).slice(-limits.window);
      if (blank > limits.whitespace) {
        return {
          kind: "whitespace",
          snippet: JSON.stringify(buffer.slice(-40)),
        };
      }
      // Tail periodic with period p over repeats copies: s[i] === s[i - p]
      // for the last (repeats - 1) * p chars. Shift-invariant, so any chunk
      // boundary inside a loop sees it. Mismatches exit on the first char.
      const n = buffer.length;
      for (let p = limits.minPeriod; p * limits.repeats <= n; p++) {
        let i = 1;
        const span = (limits.repeats - 1) * p;
        while (
          i <= span &&
          buffer.charCodeAt(n - i) === buffer.charCodeAt(n - i - p)
        )
          i++;
        if (i > span) return { kind: "repeat", snippet: buffer.slice(-p) };
      }
      return null;
    },
  };
}

/** Thrown when the watchdog aborts a call; a gateway's `retry` feeds the message into the next attempt. */
export class RepetitionLoopError extends Error {
  constructor(readonly loop: LoopDetected) {
    super(
      `Previous attempt entered a repetition loop (${loop.kind}: ${loop.snippet.slice(0, 120)}). Emit each distinct item once, keep whitespace minimal, and close every JSON array and object.`
    );
    this.name = "RepetitionLoopError";
  }
}
