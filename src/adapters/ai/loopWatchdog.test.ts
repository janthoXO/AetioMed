import { describe, expect, it } from "vitest";
import { createLoopWatchdog } from "./loopWatchdog.js";

/** Feeds `text` in small token-like chunks; first detection or null. */
function run(text: string, chunk = 4) {
  const watchdog = createLoopWatchdog();
  for (let i = 0; i < text.length; i += chunk) {
    const hit = watchdog.feed(text.slice(i, i + chunk));
    if (hit) return { ...hit, at: i };
  }
  return null;
}

const symptoms = [
  "fever",
  "productive cough",
  "pleuritic chest pain",
  "dyspnoea on exertion",
  "night sweats",
  "fatigue",
  "loss of appetite",
  "weight loss of 3 kg",
  "tachycardia",
  "tachypnoea",
  "crackles over the left lower lobe",
  "dullness to percussion",
  "reduced breath sounds",
  "rigors",
  "myalgia",
];

describe("createLoopWatchdog", () => {
  it("passes long distinct clinical JSON with repeated keys", () => {
    const plans = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `Procedure ${i}`,
        {
          requests: [
            {
              provider: "text",
              input: {},
              alt: `finding ${i}: ${symptoms[i % 15]} noted`,
            },
          ],
          relevance: "optional",
        },
      ])
    );
    expect(run(JSON.stringify({ symptoms }))).toBeNull();
    expect(run(JSON.stringify({ plans }, null, 2))).toBeNull();
    expect(
      run(
        JSON.stringify({ reasons: ["Normal. Normal. Normal. Normal. Normal."] })
      )
    ).toBeNull();
  });

  it("catches a whitespace runaway", () => {
    // non-periodic mix: a pure "\n" run is caught as a repeat already
    let seed = 1;
    const ws = Array.from({ length: 500 }, () => {
      seed = (seed * 48271) % 2147483647;
      return " \n\t"[seed % 3];
    }).join("");
    expect(run('{"symptoms": [' + ws)).toMatchObject({ kind: "whitespace" });
    expect(run('{"symptoms": [' + "\n".repeat(500))).not.toBeNull();
  });

  it("catches a one-item loop soon after the third copy", () => {
    const item = '{"name":"crackles over the left lower lobe"},';
    const hit = run('{"symptoms":[' + item.repeat(50));
    expect(hit).toMatchObject({ kind: "repeat" });
    expect(hit!.at).toBeLessThan(14 + item.length * 4);
  });

  it("catches a two-item alternating loop", () => {
    const pair = '"fever","productive cough with green sputum",';
    expect(run('{"symptoms":[' + pair.repeat(50))).toMatchObject({
      kind: "repeat",
    });
  });

  it("sees a loop across any chunking", () => {
    const text = "[" + '"pleuritic chest pain on the left",'.repeat(20);
    for (const chunk of [1, 3, 7, 50]) expect(run(text, chunk)).not.toBeNull();
  });
});
