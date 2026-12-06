import { describe, expect, it, vi } from "vitest";
import z from "zod";
import { InMemoryAnamnesisCatalog } from "@/adapters/catalog/anamnesis/index.js";
import { defineModalityProvider } from "@/core/graph/shared/modality/ports.js";
import type { GraphRuntime } from "./runtime.js";
import { makeRerolls } from "./reroll.js";

/** Planner answers `requests` for "Allergies"; providers echo their alt. */
function rerollsPlanning(requests: unknown[]) {
  const render = vi.fn(async (batch: { alt: string }[]) =>
    batch.map((b) => new TextEncoder().encode(b.alt))
  );
  const provider = (id: string) =>
    defineModalityProvider({
      id,
      mime: id === "text" ? "text/plain" : "image/svg+xml",
      description: id,
      inputSchema: z.object({ codes: z.array(z.string()).optional() }),
      render,
    });
  const runtime = {
    llm: {
      structured: vi.fn(async (_c, _p, schema: z.ZodType) =>
        schema.parse({ plans: { Allergies: { requests } } })
      ),
    },
    catalogs: { anamnesis: new InMemoryAnamnesisCatalog(["Allergies"]) },
    log: { error: vi.fn(), info: vi.fn() },
  } as unknown as GraphRuntime;
  const providers = [provider("text"), provider("image")];
  return {
    rerolls: makeRerolls(
      runtime,
      {
        anamnesis: providers,
        chiefComplaint: providers,
        procedureResult: providers,
      },
      false
    ),
    render,
  };
}

const sections = {
  patient: "58, male.",
  chiefComplaint: "",
  anamnesis: "### Allergies\nPenicillin.",
  procedures: "",
};

describe("rerolls", () => {
  it("mimeOf: the registered provider's MIME, undefined otherwise", () => {
    const { rerolls } = rerollsPlanning([]);
    expect(rerolls.mimeOf("anamnesis", "image")).toBe("image/svg+xml");
    expect(rerolls.mimeOf("anamnesis", "nope")).toBeUndefined();
  });

  it("planUnit returns the unit's planned requests and renders nothing", async () => {
    const requests = [
      { provider: "text", input: {}, alt: "Penicillin allergy." },
      { provider: "image", input: { codes: ["N"] }, alt: "Normal ECG." },
    ];
    const { rerolls, render } = rerollsPlanning(requests);
    const planned = await rerolls.planUnit(
      { field: "anamnesis", category: "Allergies" },
      {
        diagnosis: { name: "x" },
        outlineSections: sections,
        revision: "## Revision request\nadd penicillin",
      }
    );
    expect(planned).toEqual(requests);
    expect(render).not.toHaveBeenCalled();
  });

  it("render renders exactly the requests given, in order", async () => {
    const { rerolls, render } = rerollsPlanning([]);
    const parts = await rerolls.render("anamnesis", [
      { provider: "text", input: {}, alt: "b" },
      { provider: "image", input: {}, alt: "a" },
    ]);
    expect(parts.map((p) => [p.type, p.alt])).toEqual([
      ["text/plain", "b"],
      ["image/svg+xml", "a"],
    ]);
    expect(render).toHaveBeenCalledTimes(2);
  });
});
