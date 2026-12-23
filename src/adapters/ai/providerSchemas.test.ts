import { describe, expect, it } from "vitest";
import z from "zod";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { portableSchema } from "./portableSchema.js";
import { googleSchema, openAiSchema } from "./providerSchemas.js";

const json = portableSchema(
  toJsonSchema(
    z.object({
      step: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("a") }),
        z.object({ kind: z.literal("b"), n: z.number().min(1) }),
      ]),
      list: z.array(z.object({ x: z.string() })).max(3),
    })
  ) as Record<string, unknown>
);

describe("provider schema deltas", () => {
  it("openai: oneOf → anyOf, every object closed, const and bounds kept", () => {
    const out = openAiSchema({
      ...json,
      // an object zod left open must still go out closed
      properties: {
        ...(json.properties as object),
        o: { type: "object", properties: {}, required: [] },
      },
    });
    expect(JSON.stringify(out)).not.toContain('"oneOf"');
    expect(out).toMatchObject({
      additionalProperties: false,
      properties: {
        step: {
          anyOf: [
            {
              additionalProperties: false,
              properties: { kind: { const: "a" } },
            },
            { properties: { n: { minimum: 1 } } },
          ],
        },
        list: { maxItems: 3, items: { additionalProperties: false } },
        o: { additionalProperties: false },
      },
    });
  });

  it("google: const → enum, oneOf → anyOf, bounds kept", () => {
    const out = googleSchema(json);
    expect(JSON.stringify(out)).not.toMatch(/"(const|oneOf)"/);
    expect(out).toMatchObject({
      properties: {
        step: {
          anyOf: [
            { properties: { kind: { type: "string", enum: ["a"] } } },
            { properties: { n: { minimum: 1 } } },
          ],
        },
        list: { maxItems: 3 },
      },
    });
  });

  it("leaves the input untouched", () => {
    const before = JSON.stringify(json);
    openAiSchema(json);
    googleSchema(json);
    expect(JSON.stringify(json)).toBe(before);
  });
});
