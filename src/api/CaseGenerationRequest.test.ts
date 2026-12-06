import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { makeCaseGenerationRequestSchema } from "./CaseGenerationRequest.js";
import { ConfigSchema } from "@/core/graph/config.js";

const schema = makeCaseGenerationRequestSchema(
  ConfigSchema.parse({ LLM_PROVIDER: "ollama", LLM_MODEL: "llama3.1" }),
  { icd: false }
);

describe("CaseGenerationRequestSchema — actions", () => {
  const plan = [
    { fixed: false, text: "" },
    { fixed: true, text: "## General" },
    { fixed: false, text: "" },
  ];

  it("generate defaults language to en and mode to normal", () => {
    const r = schema.parse({ action: "generate", diagnosis: "Influenza" });
    expect(r.language).toBe("en");
    expect(r).toMatchObject({ mode: "normal" });
  });

  it("a body without a known action is rejected", () => {
    expect(schema.safeParse({ diagnosis: "Influenza" }).success).toBe(false);
    expect(
      schema.safeParse({ action: "continue", diagnosis: "Influenza" }).success
    ).toBe(false);
  });

  it("userInstructions is one string", () => {
    const ok = { action: "generate", diagnosis: "Influenza" };
    expect(schema.safeParse({ ...ok, userInstructions: "x" }).success).toBe(
      true
    );
    expect(
      schema.safeParse({ ...ok, userInstructions: { general: "x" } }).success
    ).toBe(false);
  });

  it("acceptPlan and refinePlan need a plan; every action needs a diagnosis (#238)", () => {
    expect(
      schema.safeParse({ action: "acceptPlan", diagnosis: "Influenza" }).success
    ).toBe(false);
    expect(
      schema.safeParse({ action: "acceptPlan", diagnosis: "Influenza", plan })
        .success
    ).toBe(true);
    expect(schema.safeParse({ action: "acceptPlan", plan }).success).toBe(
      false
    );
    expect(
      schema.safeParse({
        action: "refinePlan",
        diagnosis: "Influenza",
        plan,
        section: 1,
        instruction: "x",
        recipe: [],
      }).success
    ).toBe(true);
  });

  it("a non-canonical plan fails with the canonical-shape message", () => {
    const r = schema.safeParse({
      action: "acceptPlan",
      diagnosis: "Influenza",
      plan: [{ fixed: true, text: "## General" }],
    });
    expect(r.success).toBe(false);
    expect(
      r.error?.issues.some((i) => i.message.startsWith("A plan must alternate"))
    ).toBe(true);
  });

  it("refineField: sections default to empty, target is optional, outline paths are gone", () => {
    const r = schema.parse({
      action: "refineField",
      diagnosis: "Influenza",
      regenerate: [{ path: ["chiefComplaint"] }],
    });
    expect(r).toMatchObject({ sections: {} });
    expect("target" in r && r.target).toBeFalsy();
    expect(
      schema.safeParse({
        action: "refineField",
        diagnosis: "Influenza",
        regenerate: [{ path: ["outline"] }],
      }).success
    ).toBe(false);
  });

  it("context is optional on every action and passes through unread", () => {
    const r = schema.parse({
      action: "generate",
      diagnosis: "Influenza",
      context: "garbage",
    });
    expect(r.context).toBe("garbage");
  });

  it("contract: one branch per action", () => {
    const json = z.toJSONSchema(schema, { io: "input" }) as {
      oneOf?: { properties: { action: { const: string } } }[];
      anyOf?: { properties: { action: { const: string } } }[];
    };
    const branches = json.oneOf ?? json.anyOf!;
    expect(branches.map((b) => b.properties.action.const)).toEqual([
      "generate",
      "acceptPlan",
      "refinePlan",
      "refineField",
    ]);
  });
});

describe("CaseGenerationRequestSchema — generationFlags", () => {
  it("rejects an explicit empty array", () => {
    // `.min(1)` must reject `[]` at API boundary: 400, not 500 from graph.
    const result = schema.safeParse({
      action: "generate",
      diagnosis: "Influenza",
      generationFlags: [],
    });

    expect(result.success).toBe(false);
  });

  it("defaults to all four fields when omitted", () => {
    const result = schema.parse({
      action: "generate",
      diagnosis: "Influenza",
    });

    expect(result.generationFlags).toEqual([
      "patient",
      "chiefComplaint",
      "anamnesis",
      "procedures",
    ]);
  });

  it("accepts a procedures-only request — the service expands it internally", () => {
    const result = schema.parse({
      action: "generate",
      diagnosis: "Influenza",
      generationFlags: ["procedures"],
    });

    expect(result.generationFlags).toEqual(["procedures"]);
  });
});

describe("CaseGenerationRequestSchema — language", () => {
  it("accepts a language in the deployment's configured LANGUAGES", () => {
    const configuredSchema = makeCaseGenerationRequestSchema(
      ConfigSchema.parse({
        LLM_PROVIDER: "ollama",
        LLM_MODEL: "llama3.1",
        LANGUAGES: "en,de,fr",
      }),
      { icd: false }
    );

    const result = configuredSchema.safeParse({
      action: "generate",
      diagnosis: "Influenza",
      language: "fr",
    });

    expect(result.success).toBe(true);
  });

  it("rejects a language outside the deployment's configured LANGUAGES as a validation (400-worthy) failure, not a 500", () => {
    // Default LANGUAGES is en,de — es is not configured.
    const result = schema.safeParse({
      action: "generate",
      diagnosis: "Influenza",
      language: "es",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a language name: the wire value is a code", () => {
    const result = schema.safeParse({
      action: "generate",
      diagnosis: "Influenza",
      language: "German",
    });

    expect(result.success).toBe(false);
  });
});

describe("CaseGenerationRequestSchema — diagnosis by ICD config (#238)", () => {
  const base = { LLM_PROVIDER: "ollama", LLM_MODEL: "llama3.1" };
  const withIcd = makeCaseGenerationRequestSchema(ConfigSchema.parse(base), {
    icd: true,
  });
  const withoutIcd = makeCaseGenerationRequestSchema(ConfigSchema.parse(base), {
    icd: false,
  });

  it("ICD on: icd alone or a name alone is enough, neither is a 400", () => {
    expect(withIcd.safeParse({ action: "generate", icd: "CA40" }).success).toBe(
      true
    );
    expect(
      withIcd.safeParse({ action: "generate", diagnosis: "Pneumonia" }).success
    ).toBe(true);
    expect(withIcd.safeParse({ action: "generate" }).success).toBe(false);
  });

  it("ICD off: a name is required, icd only rides along", () => {
    expect(
      withoutIcd.safeParse({ action: "generate", icd: "CA40" }).success
    ).toBe(false);
    expect(
      withoutIcd.safeParse({ action: "generate", diagnosis: "Pneumonia" })
        .success
    ).toBe(true);
    expect(
      withoutIcd.safeParse({
        action: "generate",
        diagnosis: "Pneumonia",
        icd: "CA40",
      }).success
    ).toBe(true);
  });
});
