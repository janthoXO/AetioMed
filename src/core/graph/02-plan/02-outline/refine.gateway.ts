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
     * Heading segments the request names: each one's new body (or, for a
     * heading over subsections, one of theirs) must be in the answer — a
     * model otherwise "refines" its neighbours instead.
     */
    focus?: number[] | undefined;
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
  // Per named section: itself, or the subsections under a named heading.
  const required = (input.focus ?? []).map((focus) =>
    headings.filter(
      ({ index }) =>
        index === focus ||
        (index > focus &&
          !input.plan
            .slice(focus + 1, index)
            .some(
              (s) => s.fixed && level(s.text) <= level(input.plan[focus]!.text)
            ))
    )
  );
  // Current body of a heading segment: a frozen General carries its body in
  // the heading segment itself (#221), every other one in the segment after.
  const bodyOf = (index: number) => {
    const text = input.plan[index]!.text;
    return text.includes("\n")
      ? text.slice(text.indexOf("\n") + 1).trim()
      : (input.plan[index + 1]?.text ?? "").trim();
  };
  const changed = (index: number, text: string | null): text is string =>
    text !== null && text.trim() !== bodyOf(index);
  // One nullable key per heading, not an array of { heading, text }: every
  // section at most once by construction, and the output has a fixed size.
  // An array lets a model repeat items until the context runs out (seen with
  // Gemma under vLLM guided decoding).
  const schema = z
    .object(
      Object.fromEntries(
        headings.map((h) => [
          h.heading,
          z
            .string()
            .nullable()
            .describe(
              "The complete new body of this section, without its heading, or null if it stays exactly as it is."
            ),
        ])
      )
    )
    .superRefine((sections, ctx) => {
      for (const options of required)
        if (!options.some((r) => changed(r.index, sections[r.heading] ?? null)))
          ctx.addIssue({
            code: "custom",
            message: `The request names this section, so it must be rewritten: give a new body for ${options.map((r) => `"${r.heading}"`).join(" or ")}.`,
          });
    });

  const system = buildSystemPrompt(
    input.language,
    section(
      "Role",
      `You are an expert medical educator revising a clinical case outline for a training simulator. The outline is the single source of truth for the case; downstream authors write each field from its section only.`
    ),
    section(
      "Rules",
      `- Change only what the request needs. A section given as null stays byte-identical.
- For every section give its complete new body, or null when it stays as it is: a change in one section (e.g. the patient's age) often forces changes in others (anamnesis, procedure results). Missing one leaves the case inconsistent.
- General holds the teaching design (hallmarks, distractors, the diagnostic label placed); update it when the design changes. Patient, Chief complaint and Anamnesis state facts only, no pedagogical labels; Procedures is the results strategy.
- Keep the diagnostic label below realised exactly, and never name the diagnosis in Patient, Chief complaint or Anamnesis.
- The request may put notes under heading lines of the outline (possibly in another language): notes under a heading are about that section; text outside any heading is about the outline as a whole.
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

  return new Map(
    headings.flatMap(({ index, heading }) => {
      const text = result[heading] ?? null;
      return changed(index, text) ? [[index, text] as const] : [];
    })
  );
}
