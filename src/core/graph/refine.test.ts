import { describe, expect, it, vi } from "vitest";
import type { GraphRuntime } from "@/core/graph/runtime.js";
import { parseTaggedOutline } from "@/core/graph/shared/outline/segments.js";
import { taggedOutlineFixture } from "@/core/graph/shared/outline/fixtures.js";
import { makeRefiner, type PlanFacts } from "./refine.js";

const plan = parseTaggedOutline(
  taggedOutlineFixture({ anamnesisCategories: ["Allergies"] })
);

describe("refiner.settle", () => {
  it("the judge's revision keeps the author's note", async () => {
    const answers = [
      { accepted: false, reasons: ["two ACE inhibitors"], suggestion: null },
      Object.fromEntries(
        [
          "## General",
          "## Patient",
          "## Chief complaint",
          "### Allergies",
          "## Procedures",
        ].map((h) => [h, null])
      ),
    ];
    const structured = vi.fn(
      async (_c, _p, schema: { parse: (v: unknown) => unknown }) =>
        schema.parse(answers.shift())
    );
    const runtime = {
      llm: { structured },
      log: { info: vi.fn(), error: vi.fn() },
    } as unknown as GraphRuntime;
    const facts: PlanFacts = {
      plan,
      planLanguage: "en",
      diagnosis: { name: "Influenza" },
      difficulty: "medium",
      recipe: [],
    };

    await makeRefiner(runtime).settle(
      facts,
      new Map([[9, "Ramipril."]]),
      "### Allergies\nAdd Ramipril."
    );

    const revisionPrompt = structured.mock.calls[1]![1] as { user: string };
    expect(revisionPrompt.user).toContain("two ACE inhibitors");
    expect(revisionPrompt.user).toContain("### Allergies\nAdd Ramipril.");
  });
});
