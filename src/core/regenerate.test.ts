// refineField (#272): graph faked at renderCase / rerolls; checks
// what each path depth runs and how the code holds the result to the path.
import { describe, expect, it, vi } from "vitest";
import { EventBus } from "@/core/event-bus.js";
import { createCaseGenerationService } from "@/core/caseGenerationService.js";
import { createJobEventChannel } from "@/core/jobEvents/index.js";
import type { GraphAppContext } from "@/core/graph/appContext.js";
import type { CaseGenerationRequest } from "@/api/index.js";
import { encodeText } from "@/core/graph/shared/domain/ContentPart.js";
import { decodeContext } from "@/core/generationContext.js";

type Planned = { provider: string; input: unknown; alt: string }[];
const MIME: Record<string, string> = {
  text: "text/plain",
  image: "image/svg+xml",
};
const T0 = "text/plain";
const IMG = "image/svg+xml";
const p = (type: string, alt: string) => ({ type, alt });
const planned = (type: string, alt: string) => ({
  provider: type === IMG ? "image" : "text",
  input: {},
  alt,
});

const CURRENT = {
  patient: {
    name: "Max",
    age: 58,
    gender: "male" as const,
    height: 180,
    weight: 80,
  },
  chiefComplaint: [p(T0, "cc0"), p(IMG, "cc1")],
  anamnesis: [
    { category: "Allergien", parts: [p(T0, "a0"), p(IMG, "a1")] },
    { category: "Familie", parts: [p(T0, "f0")] },
  ],
  procedures: [
    {
      code: "ECG-1",
      name: "ECG",
      parts: [p(T0, "e0"), p(IMG, "e1"), p(T0, "e2")],
    },
    { code: 7, name: "Free ECG", parts: [p(T0, "x0"), p(IMG, "x1")] },
  ],
};

function fake() {
  const planUnit = vi.fn(async (): Promise<Planned> => []);
  const render = vi.fn(async (_field: string, reqs: Planned) =>
    reqs.map((r) => ({
      type: MIME[r.provider]!,
      value: encodeText(r.alt),
      alt: r.alt,
    }))
  );
  const mimeOf = vi.fn((_f: string, provider: string) => MIME[provider]);
  const patient = vi.fn(async () => ({ ...CURRENT.patient, age: 6 }));
  const renderCase = vi.fn(async () => ({
    chiefComplaint: [{ type: T0, value: encodeText("new"), alt: "new" }],
  }));
  const planCase = vi.fn();
  const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const leaf = { name: "ECG", code: "ECG-1" };
  const graph = {
    config: { TRANSLATION_SANDWICH: true, LANGUAGES: ["en", "de"] },
    runtime: {
      log,
      catalogs: {
        diagnosis: { toEnglish: (name: string) => name },
        anamnesis: {
          list: () => ["Allergies", "Family"],
          fromEnglish: (c: string, l: string) =>
            l === "de"
              ? (
                  { Allergies: "Allergien", Family: "Familie" } as Record<
                    string,
                    string
                  >
                )[c]
              : c,
          providers: () => undefined,
        },
        procedures: {
          tree: () => ({
            categories: [
              { name: "Cardiology", categories: [], procedures: [leaf] },
            ],
            procedures: [],
          }),
        },
      },
    },
    planCase,
    renderCase,
    rerolls: { planUnit, render, mimeOf, patient },
    translateOutline: undefined,
  } as unknown as GraphAppContext;
  const service = createCaseGenerationService(
    graph,
    new EventBus(),
    createJobEventChannel()
  );
  return {
    service,
    planUnit,
    render,
    mimeOf,
    patient,
    renderCase,
    planCase,
  };
}
type F = ReturnType<typeof fake>;

const SECTIONS = {
  patient: "58, male.",
  chiefComplaint: "Sharp pain.",
  anamnesis: "None.",
  procedures: "ECG.",
};

/** A refineField call: no context, the client's target and sections. */
async function regen(
  f: F,
  regenerate: unknown[],
  opts: { language?: string; target?: unknown; sections?: unknown } = {}
) {
  const result = await f.service.generate({
    action: "refineField",
    diagnosis: "Influenza",
    language: opts.language ?? "en",
    regenerate,
    target: "target" in opts ? opts.target : CURRENT,
    sections: "sections" in opts ? opts.sections : SECTIONS,
  } as unknown as CaseGenerationRequest);
  return { result };
}

const lastRevision = (f: F) =>
  (f.planUnit.mock.lastCall as unknown as [unknown, { revision: string }])[1]
    .revision;

describe("field, no instruction, no target", () => {
  it("renderCase narrowed to the field, from the client's sections as they are; no plan, no overlay", async () => {
    const f = fake();
    const { result } = await regen(f, [{ path: ["chiefComplaint"] }], {
      target: undefined,
    });
    const call = f.renderCase.mock.calls.at(-1) as unknown as [
      {
        generationFlags: string[];
        outlineSections: Record<string, string>;
        diagnosis: unknown;
      },
    ];
    expect(call[0].generationFlags).toEqual(["chiefComplaint"]);
    expect(call[0].outlineSections).toEqual(SECTIONS);
    expect(call[0].diagnosis).toEqual({ name: "Influenza" });
    expect(f.planCase).not.toHaveBeenCalled();
    expect(result.status).toBe("done");
    expect(result.pieces).toHaveLength(1);
    expect(result.pieces![0]).toMatchObject({ path: ["chiefComplaint"] });
    // The cache goes back as it came: empty, none was sent.
    expect(decodeContext(result.context)).toEqual({ v: 2 });
  });

  it("its own section empty: INVALID_PATH, 400", async () => {
    const f = fake();
    const { result } = await regen(f, [{ path: ["chiefComplaint"] }], {
      target: undefined,
      sections: { patient: "58, male." },
    });
    expect(result.error).toMatchObject({
      code: "INVALID_PATH",
      statusCode: 400,
    });
    expect(f.renderCase).not.toHaveBeenCalled();
  });
});

describe("unit path", () => {
  it.each([
    ["de", "Allergien"],
    ["en", "Allergies"],
  ])(
    "plans the English catalogue unit (%s) with current alts in the revision",
    async (language, category) => {
      const f = fake();
      f.planUnit.mockResolvedValue([planned(T0, "a0"), planned(IMG, "new")]);
      const { result } = await regen(
        f,
        [{ path: ["anamnesis", category], instruction: "add penicillin" }],
        {
          language,
          target: {
            ...CURRENT,
            anamnesis: [{ category, parts: CURRENT.anamnesis[0]!.parts }],
          },
        }
      );
      expect(f.planUnit).toHaveBeenCalledWith(
        { field: "anamnesis", category: "Allergies" },
        expect.objectContaining({ diagnosis: { name: "Influenza" } })
      );
      const rev = lastRevision(f);
      expect(rev).toContain("a0");
      expect(rev).toContain("a1");
      expect(rev).toContain("add penicillin");
      // only the changed part is rendered
      expect(f.render).toHaveBeenCalledWith("anamnesis", [planned(IMG, "new")]);
      expect(result.pieces).toEqual([
        expect.objectContaining({
          path: ["anamnesis", category],
          changedParts: [1],
        }),
      ]);
    }
  );

  it("a part whose MIME changed counts as changed", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(IMG, "a0"), planned(IMG, "a1")]);
    const { result } = await regen(
      f,
      [{ path: ["anamnesis", "Allergien"], instruction: "x" }],
      { language: "de" }
    );
    expect(f.render).toHaveBeenCalledWith("anamnesis", [planned(IMG, "a0")]);
    expect(result.pieces![0]).toMatchObject({ changedParts: [0] });
  });

  it("a changed part count renders the whole unit, no changedParts", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(T0, "only")]);
    const { result } = await regen(
      f,
      [{ path: ["anamnesis", "Allergien"], instruction: "x" }],
      { language: "de" }
    );
    expect(f.render).toHaveBeenCalledWith("anamnesis", [planned(T0, "only")]);
    expect(result.pieces![0]).not.toHaveProperty("changedParts");
  });

  it("nothing changed: UNCHANGED, 422", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(T0, "a0"), planned(IMG, "a1")]);
    const { result } = await regen(
      f,
      [{ path: ["anamnesis", "Allergien"], instruction: "x" }],
      { language: "de" }
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ code: "UNCHANGED", statusCode: 422 });
    expect(f.render).not.toHaveBeenCalled();
    expect(f.planUnit).toHaveBeenCalledTimes(2);
  });

  it("nothing changed once: told so, the retry's change goes through", async () => {
    const f = fake();
    f.planUnit
      .mockResolvedValueOnce([planned(T0, "a0"), planned(IMG, "a1")])
      .mockResolvedValueOnce([planned(T0, "new"), planned(IMG, "a1")]);
    const { result } = await regen(
      f,
      [{ path: ["anamnesis", "Allergien"], instruction: "x" }],
      { language: "de" }
    );
    expect(result.status).toBe("done");
    expect(result.pieces![0]).toMatchObject({ changedParts: [0] });
    const second = f.planUnit.mock.calls[1] as unknown[];
    expect(JSON.stringify(second)).toContain("returned the parts unchanged");
  });

  it("part path, focused part unchanged twice: UNCHANGED", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(T0, "a0"), planned(IMG, "a1")]);
    const { result } = await regen(
      f,
      [{ path: ["anamnesis", "Allergien", 0], instruction: "x" }],
      { language: "de" }
    );
    expect(result.error).toMatchObject({ code: "UNCHANGED", statusCode: 422 });
    expect(f.planUnit).toHaveBeenCalledTimes(2);
  });

  it("a unit not in target: INVALID_PATH, 400", async () => {
    const f = fake();
    const { result } = await regen(f, [
      { path: ["anamnesis", "Nope"], instruction: "x" },
    ]);
    expect(result.error).toMatchObject({
      code: "INVALID_PATH",
      statusCode: 400,
    });
  });
});

describe("part path", () => {
  const all = [planned(T0, "n0"), planned(IMG, "n1"), planned(T0, "n2")];

  it("renders exactly the focused part, resolved from the catalogue by code", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue(all);
    const { result } = await regen(f, [
      { path: ["procedures", "ECG-1", 1], instruction: "x" },
    ]);
    expect(f.planUnit).toHaveBeenCalledWith(
      { field: "procedureResult", ref: { path: ["Cardiology"], name: "ECG" } },
      expect.anything()
    );
    expect(f.render).toHaveBeenCalledTimes(1);
    expect(f.render).toHaveBeenCalledWith("procedureResult", [all[1]]);
    expect(result.pieces).toHaveLength(1);
    expect(result.pieces![0]).toMatchObject({
      path: ["procedures", "ECG-1", 1],
      value: { alt: "n1" },
    });
    expect(result.pieces![0]).not.toHaveProperty("changedParts");
  });

  it("a freeform procedure (number code) uses its current name, no path", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(T0, "n0"), planned(IMG, "n1")]);
    await regen(f, [{ path: ["procedures", 7, 0], instruction: "x" }]);
    expect(f.planUnit).toHaveBeenCalledWith(
      { field: "procedureResult", ref: { path: [], name: "Free ECG" } },
      expect.anything()
    );
  });

  it('chief complaint: ["chiefComplaint", 0] is a part path', async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(T0, "n0"), planned(IMG, "cc1")]);
    const { result } = await regen(f, [
      { path: ["chiefComplaint", 0], instruction: "x" },
    ]);
    expect(f.planUnit).toHaveBeenCalledWith(
      { field: "chiefComplaint" },
      expect.anything()
    );
    expect(result.pieces).toEqual([
      expect.objectContaining({ path: ["chiefComplaint", 0] }),
    ]);
  });

  it("a MIME switch on the first attempt is retried with the rejection", async () => {
    const f = fake();
    f.planUnit
      .mockResolvedValueOnce([
        planned(T0, "n0"),
        planned(T0, "bad"),
        planned(T0, "n2"),
      ])
      .mockResolvedValueOnce(all);
    const { result } = await regen(f, [
      { path: ["procedures", "ECG-1", 1], instruction: "x" },
    ]);
    expect(f.planUnit).toHaveBeenCalledTimes(2);
    expect(lastRevision(f)).toMatch(/rejected/);
    expect(lastRevision(f)).toContain("part 1 must stay image/svg+xml");
    expect(result.pieces![0]).toMatchObject({ value: { alt: "n1" } });
  });

  it("a MIME switch on both attempts fails the call", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([
      planned(T0, "n0"),
      planned(T0, "bad"),
      planned(T0, "n2"),
    ]);
    const { result } = await regen(f, [
      { path: ["procedures", "ECG-1", 1], instruction: "x" },
    ]);
    expect(f.planUnit).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ code: "OFF_PATH", statusCode: 502 });
    expect(f.render).not.toHaveBeenCalled();
  });

  it("a changed part count is retried, then fails", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(T0, "n0")]);
    const { result } = await regen(f, [
      { path: ["procedures", "ECG-1", 0], instruction: "x" },
    ]);
    expect(f.planUnit).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({ code: "OFF_PATH", statusCode: 502 });
    expect(f.render).not.toHaveBeenCalled();
  });
});

describe("chief complaint and field refine", () => {
  it('["chiefComplaint"] with an instruction is a unit refine, not a reroll', async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(T0, "new"), planned(IMG, "cc1")]);
    const { result } = await regen(f, [
      { path: ["chiefComplaint"], instruction: "shorter" },
    ]);
    expect(f.renderCase).not.toHaveBeenCalledWith(
      expect.objectContaining({ generationFlags: ["chiefComplaint"] })
    );
    expect(lastRevision(f)).toContain("shorter");
    expect(result.pieces![0]).toMatchObject({
      path: ["chiefComplaint"],
      changedParts: [0],
    });
  });

  it("anamnesis refine: one planner call and one piece per category", async () => {
    const f = fake();
    f.planUnit.mockImplementation(async () => [
      planned(T0, "z"),
      planned(IMG, "a1"),
    ]);
    const { result } = await regen(
      f,
      [{ path: ["anamnesis"], instruction: "x" }],
      { language: "de" }
    );
    expect(f.planUnit).toHaveBeenCalledTimes(2);
    expect(f.planUnit).toHaveBeenCalledWith(
      { field: "anamnesis", category: "Allergies" },
      expect.anything()
    );
    expect(f.planUnit).toHaveBeenCalledWith(
      { field: "anamnesis", category: "Family" },
      expect.anything()
    );
    expect(result.pieces!.map((x) => x.path)).toEqual([
      ["anamnesis", "Allergien"],
      ["anamnesis", "Familie"],
    ]);
  });
});

describe("patient", () => {
  it("refine: the patient section plus target patient and instruction", async () => {
    const f = fake();
    const { result } = await regen(f, [
      { path: ["patient"], instruction: "make him a child" },
    ]);
    expect(f.patient).toHaveBeenCalledWith(
      "58, male.",
      expect.stringContaining("Name: Max")
    );
    expect(f.patient.mock.lastCall![1]).toContain("make him a child");
    expect(result.pieces).toEqual([
      expect.objectContaining({
        path: ["patient"],
        value: expect.objectContaining({ age: 6 }),
      }),
    ]);
  });

  it("refine without target.patient: INVALID_PATH, 400", async () => {
    const f = fake();
    const { result } = await regen(
      f,
      [{ path: ["patient"], instruction: "x" }],
      { target: { chiefComplaint: CURRENT.chiefComplaint } }
    );
    expect(result.error).toMatchObject({
      code: "INVALID_PATH",
      statusCode: 400,
    });
    expect(f.patient).not.toHaveBeenCalled();
  });
});

describe("patient reroll", () => {
  it("target.patient without instruction: an alternative from the patient section", async () => {
    const f = fake();
    const { result } = await regen(f, [{ path: ["patient"] }]);
    expect(f.patient).toHaveBeenCalledWith(
      "58, male.",
      expect.stringContaining("alternative")
    );
    expect(result.pieces).toEqual([
      expect.objectContaining({ path: ["patient"] }),
    ]);
  });

  it("no target and no instruction: renders from its section, like any field", async () => {
    const f = fake();
    await regen(f, [{ path: ["patient"] }], { target: undefined });
    expect(f.renderCase).toHaveBeenCalledWith(
      expect.objectContaining({ generationFlags: ["patient"] })
    );
  });
});

describe("what a refineField call reads", () => {
  it("sections reach the planner as given; the diagnosis is resolved", async () => {
    const f = fake();
    f.planUnit.mockResolvedValue([planned(T0, "new"), planned(IMG, "cc1")]);
    await regen(f, [{ path: ["chiefComplaint"], instruction: "x" }], {
      sections: { patient: "P", chiefComplaint: "C" },
    });
    expect(f.planUnit).toHaveBeenCalledWith(
      { field: "chiefComplaint" },
      expect.objectContaining({
        diagnosis: { name: "Influenza" },
        outlineSections: {
          patient: "P",
          chiefComplaint: "C",
          anamnesis: "",
          procedures: "",
        },
      })
    );
  });

  it("a garbage context is ignored", async () => {
    const f = fake();
    const result = await f.service.generate({
      action: "refineField",
      diagnosis: "Influenza",
      language: "en",
      context: "bm90IGd6aXA=",
      regenerate: [{ path: ["chiefComplaint"] }],
      sections: SECTIONS,
    } as unknown as CaseGenerationRequest);
    expect(result.status).toBe("done");
  });
});
