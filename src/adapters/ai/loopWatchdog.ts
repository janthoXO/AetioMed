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

export interface LoopWatchdogOptions {
  /**
   * Ignore repeats whose repeating unit crosses a JSON string boundary (contains
   * an unescaped `"`). Only enable when every array in the output schema is
   * bounded by `maxItems`; whitespace runaways and loops inside a single
   * unbounded string are still caught.
   */
  allowBoundedRepeats?: boolean;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text.charCodeAt(i) === 92; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function hasUnescapedQuote(text: string, start: number): boolean {
  for (let i = start; i < text.length; i++) {
    if (text.charCodeAt(i) === 34 && !isEscaped(text, i)) return true;
  }
  return false;
}

export function createLoopWatchdog(
  limits = LOOP_LIMITS,
  options?: LoopWatchdogOptions
) {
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
        if (i > span) {
          if (
            options?.allowBoundedRepeats &&
            hasUnescapedQuote(buffer, n - p)
          ) {
            continue;
          }
          return { kind: "repeat", snippet: buffer.slice(-p) };
        }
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
