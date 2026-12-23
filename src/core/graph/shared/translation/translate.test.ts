import { describe, expect, it, vi } from "vitest";
import z from "zod";
import { keyedTranslationSchema } from "./translate.js";
import { generateProceduresFromEnglish } from "@/core/graph/05-translate-out/gateway.js";
import { nodeKey } from "@/core/graph/shared/domain/ProcedureTree.js";
import type { GraphRuntime } from "@/core/graph/runtime.js";

describe("keyedTranslationSchema", () => {
  const keys = ["chiefComplaint.0.alt", "Family History"];
  const schema = keyedTranslationSchema(keys);

  it("emits no propertyNames (vLLM/xgrammar rejects it) and requires every key", () => {
    const json = JSON.stringify(z.toJSONSchema(schema));
    expect(json).not.toContain("propertyNames");
    expect(z.toJSONSchema(schema).required).toEqual(keys);
  });

  it("fails on a missing key, strips extras", () => {
    expect(schema.safeParse({ [keys[0]!]: "x" }).success).toBe(false);
    expect(
      schema.parse({ [keys[0]!]: "a", [keys[1]!]: "b", extra: "c" })
    ).toEqual({ [keys[0]!]: "a", [keys[1]!]: "b" });
  });
});

describe("generateProceduresFromEnglish", () => {
  it("sends ids as grammar keys and the path as context, maps back to node keys", async () => {
    const structured = vi.fn(async () => ({
      "0": "Kardiologie",
      "1": "Ruhe-EKG",
    }));
    const runtime = {
      llm: { structured, text: vi.fn() },
      log: { info() {}, warn() {}, error() {} },
    } as unknown as GraphRuntime;
    const cardiology = nodeKey(["Cardiology"]);
    const ecg = nodeKey(["Cardiology", "Resting ECG"]);

    const result = await generateProceduresFromEnglish(
      runtime,
      { [cardiology]: "Cardiology", [ecg]: "Resting ECG" },
      "de"
    );

    expect(result).toEqual({ [cardiology]: "Kardiologie", [ecg]: "Ruhe-EKG" });
    const [, prompt, schema] = structured.mock.calls[0] as unknown as [
      unknown,
      { user: string },
      z.ZodObject,
    ];
    expect(Object.keys(schema.shape)).toEqual(["0", "1"]);
    expect(prompt.user).toContain("Cardiology › Resting ECG");
  });
});
