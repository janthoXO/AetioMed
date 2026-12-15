// Plan mode: no `plan` stops at `planned` (plan mode) or hands plan over via
// `onPlan` (normal mode); with `plan` skips planning. Graph faked at
// `planCase`/`renderCase`/`translateOutline`: tests service orchestration only.
import { describe, expect, it, vi } from "vitest";
import { EventBus } from "@/core/event-bus.js";
import {
  createCaseGenerationService,
  type PlanPayload,
} from "@/core/caseGenerationService.js";
import { createJobEventChannel } from "@/core/jobEvents/index.js";
import type {
  GraphAppContext,
  PlanCaseInput,
  RenderCaseInput,
} from "@/core/graph/appContext.js";
import {
  freezeGeneral,
  outlineSections,
  type OutlineSegments,
} from "@/core/graph/shared/outline/segments.js";
import type { CaseGenerationRequest } from "@/api/index.js";
import type { PlanFacts } from "@/core/graph/refine.js";
import { decodeContext } from "@/core/generationContext.js";
import { InMemoryOutlineHeadingCatalog } from "@/adapters/catalog/outlineHeadings/index.js";

// Valid English skeleton (five fixed sections); `checkSkeleton` accepts.
const OUTLINE: OutlineSegments = [
  { fixed: false, text: "" },
  { fixed: true, text: "## General" },
  { fixed: false, text: "Chest pain for two hours." },
  { fixed: true, text: "## Patient" },
  { fixed: false, text: "58, male." },
  { fixed: true, text: "## Chief complaint" },
  { fixed: false, text: "Sharp pain." },
  { fixed: true, text: "## Anamnesis" },
  { fixed: false, text: "No relevant history." },
  { fixed: true, text: "## Procedures" },
  { fixed: false, text: "ECG only." },
];

/** OUTLINE with the curated German headings the fake catalogue serves. */
const GERMAN_HEADINGS = [
  "## Allgemein",
  "## Patient",
  "## Hauptbeschwerde",
  "## Anamnese",
  "## Untersuchungen",
];
const localized = (outline: OutlineSegments) => {
  let k = 0;
  return outline.map((s) =>
    s.fixed ? { fixed: true, text: GERMAN_HEADINGS[k++]! } : s
  );
};

const RECIPE = [{ source: "referral", class: "wrong" }] as const;

type Fake = {
  graph: GraphAppContext;
  refineCalls: { facts: PlanFacts; request: unknown }[];
  planCalls: PlanCaseInput[];
  renderCalls: RenderCaseInput[];
  translateCalls: { values: Record<string, string>; direction: string }[];
};

/** Graph faked at plan/case seam. `translateOutline`: out prefixes `DE:`, in swaps it for `EN:`. */
function fakeGraph(
  opts: {
    sandwich?: boolean;
    accepted?: boolean;
    outline?: OutlineSegments;
  } = {}
): Fake {
  const planCalls: PlanCaseInput[] = [];
  const renderCalls: RenderCaseInput[] = [];
  const translateCalls: Fake["translateCalls"] = [];
  const refineCalls: Fake["refineCalls"] = [];
  const sandwich = opts.sandwich ?? true;

  const graph = {
    config: {
      llm: { provider: "ollama", model: "test-model" },
      allowedLlms: undefined,
      LANGUAGES: ["en", "de"],
      TRANSLATION_SANDWICH: sandwich,
    } as GraphAppContext["config"],
    runtime: {
      catalogs: {
        diagnosis: { toEnglish: (name: string) => name },
        anamnesis: { list: () => undefined },
        outlineHeadings: new InMemoryOutlineHeadingCatalog({
          de: {
            General: "Allgemein",
            Patient: "Patient",
            "Chief complaint": "Hauptbeschwerde",
            Anamnesis: "Anamnese",
            Procedures: "Untersuchungen",
          },
        }),
      },
      llm: { structured: vi.fn(), text: vi.fn() },
    } as unknown as GraphAppContext["runtime"],
    async planCase(input: PlanCaseInput) {
      planCalls.push(input);
      return {
        diagnosis: input.diagnosis,
        userInstructions: input.userInstructions,
        outlineSegments: opts.outline ?? OUTLINE,
        outlineAccepted: opts.accepted ?? true,
        recipe: [...RECIPE],
      };
    },
    refiner: {
      async refine(facts: PlanFacts, request: unknown) {
        refineCalls.push({ facts, request });
        return new Map([[2, "refined body"]]);
      },
      async settle(facts: PlanFacts, sections: Map<number, string>) {
        const plan = facts.plan.map((s, i) =>
          sections.has(i) ? { ...s, text: sections.get(i)! } : s
        );
        return { plan, sections };
      },
    },
    async renderCase(input: RenderCaseInput) {
      renderCalls.push(input);
      return { patient: { name: "Jane", age: 58, sex: "male" } };
    },
    translateOutline: sandwich
      ? vi.fn(
          async (values: Record<string, string>, direction: "out" | "in") => {
            translateCalls.push({ values, direction });
            return Object.fromEntries(
              Object.entries(values).map(([k, v]) => [
                k,
                direction === "out" ? `DE:${v}` : `EN:${v.replace(/^DE:/, "")}`,
              ])
            );
          }
        )
      : undefined,
  } as unknown as GraphAppContext;

  return { graph, planCalls, renderCalls, translateCalls, refineCalls };
}

function request(
  overrides: Partial<CaseGenerationRequest> = {}
): CaseGenerationRequest {
  return {
    action: "generate",
    diagnosis: "Influenza",
    generationFlags: ["patient"],
    mode: "plan",
    language: "de",
    ...overrides,
  } as CaseGenerationRequest;
}

function build(fake: Fake) {
  const channel = createJobEventChannel();
  const service = createCaseGenerationService(
    fake.graph,
    new EventBus(),
    channel
  );
  return { service, channel };
}

describe("plan mode — the stop at a plan", () => {
  it("sandwich on, de: stops 'planned' with the plan translated out; renderCase is never called", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);

    const result = await service.generate(request({ jobId: "j1" }));

    expect(result.status).toBe("planned");
    expect(result.language).toBe("de");
    expect(result.plan![2]).toEqual({
      fixed: false,
      text: "DE:Chest pain for two hours.",
    });
    // Headings come from the catalogue, never from the body translator.
    expect(result.plan!.filter((s) => s.fixed).map((s) => s.text)).toEqual(
      GERMAN_HEADINGS
    );
    expect(Object.keys(fake.translateCalls[0]!.values)).toEqual([
      "0",
      "2",
      "4",
      "6",
      "8",
      "10",
    ]);
    expect(fake.renderCalls).toHaveLength(0);
  });

  it("sandwich off: the plan comes back as generated with catalogue headings, translateOutline is never called", async () => {
    const fake = fakeGraph({ sandwich: false });
    const translateSpy = vi.fn();
    fake.graph.translateOutline = translateSpy as never;
    const { service } = build(fake);

    const result = await service.generate(request());

    expect(result.status).toBe("planned");
    expect(result.plan).toEqual(localized(OUTLINE));
    expect(translateSpy).not.toHaveBeenCalled();
  });
});

describe("plan mode — frozen General (#221)", () => {
  const frozen = freezeGeneral(OUTLINE);

  it("sandwich on: dictionary heading, translated body", async () => {
    const fake = fakeGraph({ outline: frozen });
    const { service } = build(fake);

    const result = await service.generate(request());

    expect(result.plan![1]).toEqual({
      fixed: true,
      text: "## Allgemein\n\nDE:Chest pain for two hours.",
    });
    expect(fake.translateCalls[0]!.values["1"]).toBe(
      "Chest pain for two hours."
    );
  });

  it("sandwich off: heading swapped, body kept", async () => {
    const fake = fakeGraph({ sandwich: false, outline: frozen });
    const { service } = build(fake);

    const result = await service.generate(request());

    expect(result.plan![1]!.text).toBe(
      "## Allgemein\n\nChest pain for two hours."
    );
  });
});

describe("normal mode", () => {
  it("hands onPlan the English outline (mode 'normal') before the case is rendered", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);
    const onPlan = vi.fn();

    const result = await service.generate(request({ mode: "normal" }), {
      onPlan,
    });

    expect(result.status).toBe("done");
    expect(onPlan).toHaveBeenCalledWith({
      jobId: result.jobId,
      mode: "normal",
      language: "de",
      plan: OUTLINE,
      recipe: [...RECIPE],
    } satisfies PlanPayload);
    expect(fake.renderCalls[0]!.outlineSections).toEqual(
      outlineSections(OUTLINE)
    );
    // Normal mode: no reviewer, no outline translation.
    expect(fake.translateCalls).toHaveLength(0);
  });

  it("fails with OUTLINE_NOT_ACCEPTED when the judge never accepted the outline", async () => {
    const fake = fakeGraph({ accepted: false });
    const { service } = build(fake);

    const result = await service.generate(request({ mode: "normal" }));

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("OUTLINE_NOT_ACCEPTED");
    expect(fake.renderCalls).toHaveLength(0);
  });
});

/** acceptPlan from a plan-mode stop: its context (cache), a plan. */
function accept(
  planned: { context?: string | undefined; plan?: OutlineSegments },
  overrides: Partial<CaseGenerationRequest> = {}
): CaseGenerationRequest {
  return {
    action: "acceptPlan",
    diagnosis: "Influenza",
    generationFlags: ["patient"],
    language: "de",
    context: planned.context,
    plan: planned.plan,
    ...overrides,
  } as CaseGenerationRequest;
}

describe("generation context (#272): a cache, never required", () => {
  it("a plan-mode stop returns the plan, its recipe and the plan cache", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);
    const planned = await service.generate(request({ jobId: "ctx-1" }));

    expect(planned.recipe).toEqual(RECIPE);
    const cache = decodeContext(planned.context);
    expect(cache.plan).toMatchObject({ language: "de" });
    expect(cache.plan!.shown[2]).toBe(planned.plan![2]!.text);
    expect(cache.plan!.working[2]).toBe(OUTLINE[2]!.text);
  });

  it("a garbage context is ignored: the call still succeeds", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);

    const result = await service.generate(
      request({ mode: "normal", context: "bm90IGd6aXA=" })
    );

    expect(result.status).toBe("done");
    expect(decodeContext("bm90IGd6aXA=")).toEqual({ v: 2 });
  });

  it("generate without a plan cache for en: no cache entry", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);
    const result = await service.generate(
      request({ language: "en", mode: "plan" })
    );
    expect(decodeContext(result.context)).toEqual({ v: 2 });
  });
});

describe("acceptPlan, plan mode + sandwich on", () => {
  it("an unedited plan with the cache: no translate-in call, English outline rendered", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);
    const planned = await service.generate(request({ jobId: "cont-1" }));
    expect(planned.status).toBe("planned");

    const result = await service.generate(accept(planned, { jobId: "cont-1" }));

    expect(result.status).toBe("done");
    expect(result.case).toBeDefined();
    expect(
      fake.translateCalls.filter((c) => c.direction === "in")
    ).toHaveLength(0);
    expect(fake.planCalls).toHaveLength(1);
    expect(fake.renderCalls[0]!.generationFlags).toEqual(["patient"]);
    expect(fake.renderCalls[0]!.outlineSections).toEqual(
      outlineSections(OUTLINE)
    );
  });

  it("only the edited segments are translated in; a fixed heading is restored to English even if the translator mangles it", async () => {
    const fake = fakeGraph();
    // Translator mangles fixed headings; restoreSkeletonHeadings must keep
    // that from reaching checkSkeleton.
    fake.graph.translateOutline = vi.fn(
      async (values: Record<string, string>, direction: "out" | "in") => {
        fake.translateCalls.push({ values, direction });
        return Object.fromEntries(
          Object.entries(values).map(([k, v]) => [
            k,
            direction === "out"
              ? `DE:${v}`
              : k === "1"
                ? "Mangled heading nonsense"
                : `EN:${v.replace(/^DE:/, "")}`,
          ])
        );
      }
    ) as never;
    const { service } = build(fake);
    const planned = await service.generate(request({ jobId: "cont-2" }));
    expect(planned.status).toBe("planned");

    const edited = structuredClone(planned.plan!);
    edited[2]!.text = "DE:edited body";
    // Fixed heading differing from the shown one forces translate-in.
    edited[1]!.text = "DE:## General (retyped)";

    const result = await service.generate(accept(planned, { plan: edited }));

    expect(result.status).toBe("done");
    const inCalls = fake.translateCalls.filter((c) => c.direction === "in");
    // Only the two edited segments translated; rest from the cache.
    expect(inCalls).toHaveLength(1);
    expect(inCalls[0]!.values).toEqual({
      "1": "DE:## General (retyped)",
      "2": "DE:edited body",
    });
    const expectedOutline = structuredClone(OUTLINE);
    expectedOutline[2]!.text = "EN:edited body";
    expect(fake.renderCalls[0]!.outlineSections).toEqual(
      outlineSections(expectedOutline)
    );
  });

  it("without a context every non-empty segment is translated in", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);
    const planned = await service.generate(request({ jobId: "cont-3" }));

    const result = await service.generate(
      accept(planned, { context: undefined })
    );

    expect(result.status).toBe("done");
    const inCalls = fake.translateCalls.filter((c) => c.direction === "in");
    expect(inCalls).toHaveLength(1);
    const nonEmpty = planned.plan!.flatMap((s, i) =>
      s.text.trim() === "" ? [] : [String(i)]
    );
    expect(Object.keys(inCalls[0]!.values)).toEqual(nonEmpty);
    expect(result.error).toBeUndefined();
  });

  it("a broken skeleton fails with INVALID_PLAN, 400", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);
    const planned = await service.generate(request({ jobId: "cont-4" }));

    // Fewer than five fixed sections: restoreSkeletonHeadings leaves it
    // unchanged, checkSkeleton rejects.
    const broken = planned.plan!.slice(0, 5);

    const result = await service.generate(accept(planned, { plan: broken }));

    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({
      code: "INVALID_PLAN",
      statusCode: 400,
    });
    expect(fake.renderCalls).toHaveLength(0);
  });
});

describe("acceptPlan, sandwich off", () => {
  it("the plan goes in untranslated, headings restored to English", async () => {
    const fake = fakeGraph({ sandwich: false });
    const translateSpy = vi.fn();
    fake.graph.translateOutline = translateSpy as never;
    const { service } = build(fake);
    const planned = await service.generate(request());
    expect(planned.status).toBe("planned");

    const edited = structuredClone(planned.plan!);
    edited[2]!.text = "Brustschmerz seit zwei Stunden.";

    const result = await service.generate(accept(planned, { plan: edited }));

    expect(result.status).toBe("done");
    expect(translateSpy).not.toHaveBeenCalled();
    const expected = structuredClone(OUTLINE);
    expected[2]!.text = "Brustschmerz seit zwei Stunden.";
    expect(fake.renderCalls[0]!.outlineSections).toEqual(
      outlineSections(expected)
    );
  });
});

describe("refinePlan", () => {
  it("passes recipe and userInstructions to the refiner and returns the plan with changed + recipe", async () => {
    const fake = fakeGraph({ sandwich: false });
    const { service } = build(fake);

    const result = await service.generate({
      action: "refinePlan",
      diagnosis: "Influenza",
      language: "en",
      plan: OUTLINE,
      instruction:
        "Keep it plausible.\n\n## Patient\nmake it older\n\n  ## procedures  \nmore labs",
      recipe: [...RECIPE],
      userInstructions: "keep it short",
    } as CaseGenerationRequest);

    expect(result.status).toBe("planned");
    expect(result.recipe).toEqual(RECIPE);
    expect(result.changed).toEqual([2]);
    expect(result.plan![2]!.text).toBe("refined body");
    const { facts, request: req } = fake.refineCalls[0]!;
    expect(facts.recipe).toEqual(RECIPE);
    expect(facts.userInstructions).toBe("keep it short");
    expect(facts.diagnosis.name).toBe("Influenza");
    // Named by its heading line (trimmed, any case): Patient and Procedures.
    expect(req).toMatchObject({ focus: [3, 9] });
    expect(req.instruction).toContain("make it older");
    expect(fake.renderCalls).toHaveLength(0);
  });

  it("a comment naming no heading requires no section", async () => {
    const fake = fakeGraph({ sandwich: false });
    const { service } = build(fake);

    await service.generate({
      action: "refinePlan",
      diagnosis: "Influenza",
      language: "en",
      plan: OUTLINE,
      instruction: "less obvious, Patient older",
    } as CaseGenerationRequest);

    expect(fake.refineCalls[0]!.request.focus).toEqual([]);
  });
});

describe("jobId reuse across a plan stop", () => {
  it("the same jobId can be started again after a 'planned' stop", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);
    const planned = await service.generate(request({ jobId: "reuse-1" }));
    expect(planned.status).toBe("planned");

    const result = await service.generate(
      accept(planned, { jobId: "reuse-1" })
    );

    expect(result.status).toBe("done");
  });

  it("the same jobId cannot be started again after a 'done' stop", async () => {
    const fake = fakeGraph();
    const { service } = build(fake);
    const done = await service.generate(
      request({ mode: "normal", jobId: "reuse-2" })
    );
    expect(done.status).toBe("done");

    const again = await service.generate(
      request({ mode: "normal", jobId: "reuse-2" })
    );

    expect(again.status).toBe("failed");
    expect(again.error).toMatchObject({
      code: "JOB_ALREADY_COMPLETED",
      statusCode: 409,
    });
  });
});
