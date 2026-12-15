import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import {
  ACTIONS,
  makeCaseGenerationRequestSchemas,
  parseCaseGenerationRequest,
} from "./CaseGenerationRequest.js";
import { ConfigSchema } from "@/core/graph/config.js";

const baseEnv = { LLM_PROVIDER: "ollama", LLM_MODEL: "llama3.1" };
const schemas = makeCaseGenerationRequestSchemas(ConfigSchema.parse(baseEnv), {
  icd: false,
});
const schema = schemas.generate;

describe("CaseGenerationRequest — one schema per action", () => {
  const plan = [
    { fixed: false, text: "" },
    { fixed: true, text: "## General" },
    { fixed: false, text: "" },
  ];

  it("generate defaults language to en and mode to normal", () => {
    const r = schemas.generate.parse({ diagnosis: "Influenza" });
    expect(r.language).toBe("en");
    expect(r.mode).toBe("normal");
  });

  it("the body carries no action: the parser adds the one the route or subject named", () => {
    const r = parseCaseGenerationRequest(schemas, "generate", {
      diagnosis: "Influenza",
    });
    expect(r.success && r.data.action).toBe("generate");
    // An 'action' in the body is not a discriminator: it is ignored.
    const spoofed = parseCaseGenerationRequest(schemas, "generate", {
      action: "refineField",
      diagnosis: "Influenza",
    });
    expect(spoofed.success && spoofed.data.action).toBe("generate");
    expect(ACTIONS).toEqual([
      "generate",
      "acceptPlan",
      "refinePlan",
      "refineField",
    ]);
  });

  it("userInstructions is one string", () => {
    const ok = { diagnosis: "Influenza" };
    expect(schema.safeParse({ ...ok, userInstructions: "x" }).success).toBe(
      true
    );
    expect(
      schema.safeParse({ ...ok, userInstructions: { general: "x" } }).success
    ).toBe(false);
  });

  it("acceptPlan and refinePlan need a plan; every action needs a diagnosis (#238)", () => {
    expect(
      schemas.acceptPlan.safeParse({ diagnosis: "Influenza" }).success
    ).toBe(false);
    expect(
      schemas.acceptPlan.safeParse({ diagnosis: "Influenza", plan }).success
    ).toBe(true);
    expect(schemas.acceptPlan.safeParse({ plan }).success).toBe(false);
    expect(
      schemas.refinePlan.safeParse({
        diagnosis: "Influenza",
        plan,
        instruction: "x",
        recipe: [],
      }).success
    ).toBe(true);
    // One comment for the whole plan: no instruction, no refine.
    expect(
      schemas.refinePlan.safeParse({ diagnosis: "Influenza", plan }).success
    ).toBe(false);
  });

  it("a non-canonical plan fails with the canonical-shape message", () => {
    const r = schemas.acceptPlan.safeParse({
      diagnosis: "Influenza",
      plan: [{ fixed: true, text: "## General" }],
    });
    expect(r.success).toBe(false);
    expect(
      r.error?.issues.some((i) => i.message.startsWith("A plan must alternate"))
    ).toBe(true);
  });

  it("refineField: sections default to empty, target is optional, outline paths are gone", () => {
    const r = schemas.refineField.parse({
      diagnosis: "Influenza",
      regenerate: [{ path: ["chiefComplaint"] }],
    });
    expect(r.sections).toEqual({});
    expect(r.target).toBeUndefined();
    expect(
      schemas.refineField.safeParse({
        diagnosis: "Influenza",
        regenerate: [{ path: ["outline"] }],
      }).success
    ).toBe(false);
  });

  it("an action's schema does not accept another action's body", () => {
    expect(
      schemas.generate.safeParse({
        diagnosis: "Influenza",
        regenerate: [{ path: ["chiefComplaint"] }],
      }).success
    ).toBe(true); // unknown keys are stripped, not an error
    expect(
      schemas.refineField.safeParse({ diagnosis: "Influenza" }).success
    ).toBe(false);
  });

  it("context is optional on every action and passes through unread", () => {
    const r = schema.parse({ diagnosis: "Influenza", context: "garbage" });
    expect(r.context).toBe("garbage");
  });

  it("contract: every action exports a plain object schema without an action property", () => {
    for (const action of ACTIONS) {
      const json = z.toJSONSchema(schemas[action], { io: "input" }) as {
        type?: string;
        properties: Record<string, unknown>;
      };
      expect(json.type).toBe("object");
      expect(json.properties).not.toHaveProperty("action");
    }
  });
});

describe("CaseGenerationRequest — generationFlags", () => {
  it("rejects an explicit empty array", () => {
    // `.min(1)` must reject `[]` at API boundary: 400, not 500 from graph.
    const result = schema.safeParse({
      diagnosis: "Influenza",
      generationFlags: [],
    });

    expect(result.success).toBe(false);
  });

  it("defaults to all four fields when omitted", () => {
    const result = schema.parse({ diagnosis: "Influenza" });

    expect(result.generationFlags).toEqual([
      "patient",
      "chiefComplaint",
      "anamnesis",
      "procedures",
    ]);
  });

  it("accepts a procedures-only request — the service expands it internally", () => {
    const result = schema.parse({
      diagnosis: "Influenza",
      generationFlags: ["procedures"],
    });

    expect(result.generationFlags).toEqual(["procedures"]);
  });
});

describe("CaseGenerationRequest — language", () => {
  it("accepts a language in the deployment's configured LANGUAGES", () => {
    const configuredSchema = makeCaseGenerationRequestSchemas(
      ConfigSchema.parse({ ...baseEnv, LANGUAGES: "en,de,fr" }),
      { icd: false }
    ).generate;

    const result = configuredSchema.safeParse({
      diagnosis: "Influenza",
      language: "fr",
    });

    expect(result.success).toBe(true);
  });

  it("rejects a language outside the deployment's configured LANGUAGES as a validation (400-worthy) failure, not a 500", () => {
    // Default LANGUAGES is en,de — es is not configured.
    const result = schema.safeParse({
      diagnosis: "Influenza",
      language: "es",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a language name: the wire value is a code", () => {
    const result = schema.safeParse({
      diagnosis: "Influenza",
      language: "German",
    });

    expect(result.success).toBe(false);
  });
});

describe("CaseGenerationRequest — diagnosis by ICD config (#238)", () => {
  const withIcd = makeCaseGenerationRequestSchemas(
    ConfigSchema.parse(baseEnv),
    {
      icd: true,
    }
  ).generate;
  const withoutIcd = schemas.generate;

  it("ICD on: icd alone or a name alone is enough, neither is a 400", () => {
    expect(withIcd.safeParse({ icd: "CA40" }).success).toBe(true);
    expect(withIcd.safeParse({ diagnosis: "Pneumonia" }).success).toBe(true);
    expect(withIcd.safeParse({}).success).toBe(false);
  });

  it("ICD off: a name is required, icd only rides along", () => {
    expect(withoutIcd.safeParse({ icd: "CA40" }).success).toBe(false);
    expect(withoutIcd.safeParse({ diagnosis: "Pneumonia" }).success).toBe(true);
    expect(
      withoutIcd.safeParse({ diagnosis: "Pneumonia", icd: "CA40" }).success
    ).toBe(true);
  });
});
