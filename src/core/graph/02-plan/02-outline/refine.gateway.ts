import z from "zod";
import {
  buildPrompt,
  buildSystemPrompt,
  renderSchemaForPrompt,
  section,
  summarizeValidationError,
} from "@/core/graph/shared/prompt/prompt.js";
import { retry } from "@/core/graph/shared/prompt/retry.js";
import type { Language } from "@/core/graph/shared/domain/Language.js";
import type { Diagnosis } from "@/core/graph/shared/domain/Diagnosis.js";
import type { Difficulty } from "@/core/graph/shared/domain/Difficulty.js";
import type { RequestContext } from "@/core/graph/utils/context.js";
import type {
  GraphRuntime,
  LlmRole,
  LlmTemperature,
} from "@/core/graph/runtime.js";
import {
  joinOutline,
  sectionHeadings,
  type OutlineSegments,
} from "@/core/graph/shared/outline/segments.js";
import { rubric, type Recipe } from "./recipe.js";

/**
 * Outline refiner (#272): one structured call that rewrites only the sections
 * a request changes. Sections are named by heading line and mapped back to
 * segment indices here: an index is arbitrary to a model, a heading is not.
 * Plan-review comments, and the judge loop's revision step (judge feedback
 * as the request). Returns the new bodies by heading segment index.
 */
export async function refineOutline(
  runtime: GraphRuntime,
  input: {
    plan: OutlineSegments;
    diagnosis: Diagnosis;
    difficulty: Difficulty;
    recipe: Recipe;
    /** The generate call's instructions, kept in intent. */
    userInstructions?: string | undefined;
    /** What the request is about, e.g. "the whole outline", "procedure 'Chest X-ray', part 1". */
    target: string;
    request: string;
    /**
     * The heading segment the request is about, when it is one section: its
     * new body (or, for a heading over subsections, one of theirs) must be in
     * the answer — a model otherwise "refines" its neighbours instead.
     */
    focus?: number | undefined;
    /** Language the plan's bodies are written in; new bodies too. */
    language: Language | undefined;
    call: { role: LlmRole; temperature: LlmTemperature };
  },
  context?: RequestContext
): Promise<Map<number, string>> {
  // A heading over deeper ones (`## Anamnesis` over its `###` categories)
  // has no body of its own: its text lives in the subsections. Offered, a
  // model rewrites the whole section into the empty gap under it, duplicating
  // every subsection as plain text.
  const level = (text: string) => /^#*/.exec(text)![0].length;
  const headings = sectionHeadings(input.plan).filter(
    ({ index, heading }) =>
      !input.plan[index + 2]?.fixed ||
      level(input.plan[index + 2]!.text) <= level(heading)
  );
  const heading = z.enum(
    headings.map((h) => h.heading) as [string, ...string[]]
  );
  // The focused section, or the subsections under a focused heading.
  const required =
    input.focus === undefined
      ? []
      : headings.filter(
          ({ index }) =>
            index === input.focus ||
            (index > input.focus! &&
              !input.plan
                .slice(input.focus! + 1, index)
                .some(
                  (s) =>
                    s.fixed &&
                    level(s.text) <= level(input.plan[input.focus!]!.text)
                ))
        );
  const schema = z.object({
    affected: z
      .array(z.object({ heading, why: z.string() }))
      .describe(
        "Written FIRST: every section whose facts must change for the outline to stay consistent, with what changes in it."
      ),
    sections: z
      .array(z.object({ heading, text: z.string() }))
      .describe(
        "The complete new body of every affected section, without its heading. Sections not listed stay exactly as they are."
      )
      .refine(
        (sections) =>
          required.length === 0 ||
          sections.some((s) => required.some((r) => r.heading === s.heading)),
        {
          message: `The target section must be rewritten: include ${required.map((r) => `"${r.heading}"`).join(" or ")} in sections.`,
        }
      ),
  });

  const system = buildSystemPrompt(
    input.language,
    section(
      "Role",
      `You are an expert medical educator revising a clinical case outline for a training simulator. The outline is the single source of truth for the case; downstream authors write each field from its section only.`
    ),
    section(
      "Rules",
      `- Change only what the request needs. A section you do not list stays byte-identical.
- List affected sections first, then rewrite exactly those: a change in one section (e.g. the patient's age) often forces changes in others (anamnesis, procedure results). Missing one leaves the case inconsistent.
- General holds the teaching design (hallmarks, distractors, the diagnostic label placed); update it when the design changes. Patient, Chief complaint and Anamnesis state facts only, no pedagogical labels; Procedures is the results strategy.
- Keep the diagnostic label below realised exactly, and never name the diagnosis in Patient, Chief complaint or Anamnesis.
- Name sections by their heading exactly as given.
- Return ONLY the JSON object.`
    ),
    section(
      "Output format",
      `Return ONLY a valid JSON object:\n${renderSchemaForPrompt(schema)}`
    )
  );

  const user = buildPrompt(
    section(
      "Target diagnosis",
      `${input.diagnosis.name} ${input.diagnosis.icd ?? ""}`
    ),
    section(`Difficulty`, input.difficulty),
    section(
      "Diagnostic label (decided by the server)",
      rubric(input.recipe, input.diagnosis)
    ),
    section("Outline", joinOutline(input.plan)),
    section("The author's original instructions", input.userInstructions),
    section("Target", input.target),
    section("Request", input.request)
  );

  const result = await retry(
    async (_attempt: number, previousError?: Error) =>
      runtime.llm.structured(
        input.call,
        {
          system,
          user:
            user +
            (previousError
              ? `\n\nPrevious generation error: ${summarizeValidationError(previousError)}`
              : ""),
        },
        schema,
        context
      ),
    2,
    0,
    (error, attempt) =>
      runtime.log.error(
        `[RefineOutline] Attempt ${attempt} failed: ${error.message}`
      )
  );

  const indexOf = new Map(headings.map((h) => [h.heading, h.index]));
  return new Map(result.sections.map((s) => [indexOf.get(s.heading)!, s.text]));
}
