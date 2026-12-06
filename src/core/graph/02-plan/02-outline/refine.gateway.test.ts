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

describe("refineOutline", () => {
  it("maps heading names back to segment indices", async () => {
    const { runtime } = runtimeAnswering({
      affected: [{ heading: "### Allergies", why: "child" }],
      sections: [
        { heading: "## Patient", text: "6, male." },
        { heading: "### Allergies", text: "None." },
      ],
    });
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

  it("rejects a heading not in the plan (grammar)", async () => {
    const { runtime } = runtimeAnswering({
      affected: [],
      sections: [{ heading: "## Diagnosis", text: "x" }],
    });
    await expect(refineOutline(runtime, input)).rejects.toThrow();
  });

  it("never offers a heading over subsections (its body is theirs)", async () => {
    const { runtime } = runtimeAnswering({
      affected: [],
      sections: [{ heading: "## Anamnesis", text: "x" }],
    });
    await expect(refineOutline(runtime, input)).rejects.toThrow();
  });

  it("must rewrite the focused section, not only its neighbours", async () => {
    const { runtime } = runtimeAnswering({
      affected: [],
      sections: [{ heading: "## Patient", text: "6, male." }],
    });
    await expect(
      refineOutline(runtime, { ...input, focus: 9 })
    ).rejects.toThrow();
  });

  it("takes a subsection for a focused heading over subsections", async () => {
    const anamnesis = plan.findIndex((s) => s.text === "## Anamnesis");
    const { runtime } = runtimeAnswering({
      affected: [],
      sections: [{ heading: "### Allergies", text: "None." }],
    });
    const r = await refineOutline(runtime, { ...input, focus: anamnesis });
    expect(r.get(9)).toBe("None.");
  });
});
