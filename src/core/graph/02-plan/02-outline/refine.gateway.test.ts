import { describe, expect, it, vi } from "vitest";
import type { GraphRuntime } from "@/core/graph/runtime.js";
import { parseTaggedOutline } from "@/core/graph/shared/outline/segments.js";
import { taggedOutlineFixture } from "@/core/graph/shared/outline/fixtures.js";
import { refineOutline } from "./refine.gateway.js";

const plan = parseTaggedOutline(
  taggedOutlineFixture({ anamnesisCategories: ["Allergies"] })
);

function runtimeAnswering(answer: unknown) {
  const structured = vi.fn(
    async (_c, _p, schema: { parse: (v: unknown) => unknown }) =>
      schema.parse(answer)
  );
  return {
    runtime: {
      llm: { structured },
      log: { error: vi.fn() },
    } as unknown as GraphRuntime,
    structured,
  };
}

const input = {
  plan,
  diagnosis: { name: "Influenza" },
  difficulty: "medium" as const,
  recipe: [],
  target: "the whole outline",
  request: "make the patient a child",
  language: undefined,
  call: { role: "judge" as const, temperature: "balanced" as const },
};

/** A full answer: every offered heading, null unless given. */
const headings = [
  "## General",
  "## Patient",
  "## Chief complaint",
  "### Allergies",
  "## Procedures",
];
const answer = (changed: Record<string, string>) =>
  Object.fromEntries(headings.map((h) => [h, changed[h] ?? null]));

describe("refineOutline", () => {
  it("maps heading keys back to segment indices", async () => {
    const { runtime } = runtimeAnswering(
      answer({ "## Patient": "6, male.", "### Allergies": "None." })
    );
    const r = await refineOutline(runtime, input);
    expect(plan[3]!.text).toBe("## Patient");
    expect(plan[9]!.text).toBe("### Allergies");
    expect(r).toEqual(
      new Map([
        [3, "6, male."],
        [9, "None."],
      ])
    );
  });

  it("offers one key per section, never a heading over subsections", async () => {
    const { runtime, structured } = runtimeAnswering(answer({}));
    await refineOutline(runtime, input);
    const schema = structured.mock.calls[0]![2] as { shape: object };
    expect(Object.keys(schema.shape)).toEqual(headings);
  });

  it("treats a body sent back unchanged as untouched", async () => {
    const { runtime } = runtimeAnswering(
      answer({ "## Patient": ` ${plan[4]!.text} `, "### Allergies": "None." })
    );
    const r = await refineOutline(runtime, input);
    expect([...r.keys()]).toEqual([9]);
  });

  it("must rewrite the focused section, not only its neighbours", async () => {
    const { runtime } = runtimeAnswering(answer({ "## Patient": "6, male." }));
    await expect(
      refineOutline(runtime, { ...input, focus: [9] })
    ).rejects.toThrow();
  });

  it("a focused section sent back unchanged is not rewritten", async () => {
    const { runtime } = runtimeAnswering(
      answer({ "### Allergies": plan[10]!.text })
    );
    await expect(
      refineOutline(runtime, { ...input, focus: [9] })
    ).rejects.toThrow();
  });

  it("every named section must be rewritten", async () => {
    const { runtime } = runtimeAnswering(answer({ "## Patient": "6, male." }));
    await expect(
      refineOutline(runtime, { ...input, focus: [3, 9] })
    ).rejects.toThrow();
  });

  it("takes a subsection for a focused heading over subsections", async () => {
    const anamnesis = plan.findIndex((s) => s.text === "## Anamnesis");
    const { runtime } = runtimeAnswering(answer({ "### Allergies": "None." }));
    const r = await refineOutline(runtime, { ...input, focus: [anamnesis] });
    expect(r.get(9)).toBe("None.");
  });
});
