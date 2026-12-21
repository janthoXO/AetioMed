import type { Language } from "@/core/graph/shared/domain/Language.js";
import { retry } from "@/core/graph/shared/prompt/retry.js";
import z from "zod";
import {
  buildPrompt,
  buildSystemPrompt,
  renderSchemaForPrompt,
  section,
} from "@/core/graph/shared/prompt/prompt.js";
import type { Diagnosis } from "@/core/graph/shared/domain/Diagnosis.js";
import {
  bandsFor,
  formatBand,
  ProcedureRelevanceSchema,
  type PlannedProcedure,
  type ProcedureRelevance,
} from "@/core/graph/shared/domain/Procedure.js";
import {
  leaves,
  refLabel,
  type ProcedureRef,
} from "@/core/graph/shared/domain/ProcedureTree.js";
import type { RequestContext } from "@/core/graph/utils/context.js";
import type { GraphRuntime } from "@/core/graph/runtime.js";
import {
  allowedProviders,
  buildCompositionSchema,
  buildUnitPlanSchema,
  describeProviders,
} from "@/core/graph/shared/modality/composition.js";
import type {
  ModalityProvider,
  PlannedPart,
} from "@/core/graph/shared/modality/ports.js";
import { assertPlanRenderable } from "@/core/graph/shared/modality/pipeline.js";
import {
  presentationSection,
  diagnosisLabel,
  errorFeedback,
  type Presentation,
} from "./prompt.js";

/** Planner retries; the last attempt keeps a plan its provider's `validate` rejects. */
const PLAN_RETRIES = 2;

// ─── 2. planProcedureResults ──────────────────────────────────────────────────

/**
 * Per-procedure plan schema: a composition unit (`{ requests }`) plus
 * `relevance`, both from one non-blinded call, keyed by procedure label.
 * `unitKeys` always passed: procedure names known beforehand, never freeform.
 * Each unit offers only its allowed providers (`allowedProviders`, from the
 * catalogue's `modalityProvider` allow-lists; none in freeform).
 */
function buildProcedureResultPlanSchema(
  runtime: GraphRuntime,
  providers: ModalityProvider<unknown>[],
  procedureSteps: ProcedureRef[]
) {
  const catalog = runtime.catalogs.procedures;
  const tree = catalog.tree();
  const named = new Set(
    tree ? leaves(tree).flatMap(({ leaf }) => leaf.providers ?? []) : []
  );
  const own = new Map(
    procedureSteps.map((s) => [refLabel(s), catalog.procedure(s)?.providers])
  );
  return buildCompositionSchema(
    providers,
    procedureSteps.map(refLabel),
    (label) =>
      buildUnitPlanSchema(
        allowedProviders(providers, named, label ? own.get(label) : [])
      ).extend({
        relevance: ProcedureRelevanceSchema.describe(
          "Relevance of the procedure to the TRUE diagnosis"
        ),
      })
  );
}

/**
 * Non-blinded result step: given presentation, TRUE diagnosis and a batch of
 * procedures, PLANS result and `relevance` for each. Blinded solver can't judge
 * relevance. Rendering later, once, in `render_results` (`03procedure/index.ts`).
 *
 * `alt` rule differs here: blinded solver reasons over `alt` ONLY (no bytes
 * yet), so each `alt` must be a self-contained finding, not a label:
 *
 *   good: "Chest X-ray: consolidation of the left lower lobe with air bronchograms"
 *   bad:  "chest x-ray image"
 *
 * Findings only, never an interpretation: no impression, no diagnosis named.
 * Reading the findings is the student's job; `alt` reaches them as screen-reader
 * text, a PDF title or a text fallback.
 *
 * No test catches a bad one; solver just can't solve. See
 * `PlannedProcedureSchema` in `models/Procedure.ts`.
 */
export async function planProcedureResults(
  runtime: GraphRuntime,
  language: Language | undefined,
  presentation: Presentation,
  diagnosis: Diagnosis,
  procedureSteps: ProcedureRef[],
  providers: ModalityProvider<unknown>[],
  proceduresStrategy?: string, // the outline's `## Procedures` section
  context?: RequestContext,
  /** Refine (#272): current parts and the author's request (`revisionSection`). */
  revision?: string
): Promise<PlannedProcedure[]> {
  const procedureLabels = procedureSteps.map(refLabel);
  const schema = buildProcedureResultPlanSchema(
    runtime,
    providers,
    procedureSteps
  );

  // User-facing: planned `alt` becomes user-visible content via the renderer.
  const systemPrompt = buildSystemPrompt(
    language,
    section(
      "Role",
      `You are a medical simulator PLANNING realistic results for a batch of diagnostic procedures ordered at the same time.
The true diagnosis is known to you. Plan a result AND a relevance judgment for EACH procedure, clinically consistent with both the true diagnosis and the patient's presentation. You do not render any bytes yourself — you plan how each result should be rendered.
These procedures were chosen by a separate, BLINDED solver who does not know the true diagnosis — it ordered them based on the presentation alone, so some may turn out to be unnecessary or even contraindicated in hindsight.`
    ),

    section(
      "Rules",
      `- Provide exactly one plan entry per procedure in the batch, keyed by its exact label.
- Each plan's "alt" MUST be a self-contained statement of the clinical finding, not a bare label — a later step renders bytes from "alt" alone, without seeing anything else you produced; give the "text" provider an empty input object. Write "Chest X-ray: consolidation of the left lower lobe with air bronchograms", not "chest x-ray image".
- Each finding must be clinically consistent with the true diagnosis. Use specific, realistic medical findings (e.g., exact lab values, imaging descriptions, ECG rhythm, rate, intervals and waveforms). Keep each finding concise (1–3 sentences).
- Prefer a single request against the "text" provider per procedure, unless another available provider would clearly add value.
- Judge "relevance" relative to the TRUE diagnosis, not the blinded solver's reasoning:
  - "obligatory": essential to establishing or confirming this diagnosis.
  - "optional": clinically reasonable and supportive, but not required for this diagnosis.
  - "contraindicated": not indicated, or potentially harmful/misleading, given this diagnosis — even if the blinded solver had a reasonable reason to order it without knowing the diagnosis.
- Results are reports to the physician who ordered them: no advice such as "discuss with your doctor".
- Describe findings only, never interpret them: no impression, assessment or conclusion, and no diagnosis named, true or alternative — neither asserted ("consistent with ...", "suggestive of ...") nor ruled out ("no evidence of ..."). Interpreting the findings is the student's task. Write "absent P waves, irregularly irregular RR intervals, ventricular rate about 120/min", not "atrial fibrillation".
- Laboratory results: value, unit, reference range and a high/low flag. Where a procedure lists a reference range, report it in that unit and flag against that range.
- A report may state its clinical question only by echoing a diagnosis already named in the patient presentation verbatim, or at symptom level. Never state a suspicion of your own.
- Return ONLY the JSON object, no additional text like prefix or suffix.`
    ),

    section("Available providers", describeProviders(providers)),

    section(
      "Output format",
      `Return ONLY a valid JSON object:
${renderSchemaForPrompt(schema)}`
    )
  );

  const userPrompt = buildPrompt(
    section(
      "Results strategy",
      proceduresStrategy &&
        `From the case blueprint, written knowing the diagnosis. Follow it, including any difficulty-driven ambiguity or borderline values it specifies:
${proceduresStrategy}`
    ),

    presentationSection(presentation),

    section("True diagnosis", diagnosisLabel(diagnosis)),

    section(
      "Procedures ordered together in this batch",
      procedureSteps
        .map((step, i) => {
          const bands = bandsFor(
            runtime.catalogs.procedures.procedure(step)?.bands ?? [],
            presentation.patient
          );
          const range = bands.length
            ? ` — reference range: ${bands.map(formatBand).join("; ")}`
            : "";
          return `${i + 1}. ${procedureLabels[i]}${range}`;
        })
        .join("\n")
    ),

    revision,

    `Plan clinically realistic results for these procedures.`
  );

  console.debug(
    `[PlanProcedureResults] SystemPrompt:\n${systemPrompt}\nUserPrompt:\n${userPrompt}`
  );

  try {
    const plans = await retry(
      async (attempt, previousError) => {
        // Balanced: follow outline's workup strategy, plausible specific values.
        const res = (await runtime.llm.structured(
          { role: "generator", temperature: "balanced" },
          {
            system: systemPrompt,
            user: userPrompt + errorFeedback(previousError),
          },
          schema,
          context
        )) as {
          plans: Record<
            string,
            { requests: PlannedPart[]; relevance: ProcedureRelevance }
          >;
        };

        console.debug(
          `[PlanProcedureResults] [Attempt ${attempt}] Response:\n`,
          JSON.stringify(res, null, 2)
        );

        await assertPlanRenderable(
          providers,
          Object.fromEntries(
            Object.entries(res.plans).map(([label, p]) => [label, p.requests])
          ),
          context,
          runtime.log,
          attempt === PLAN_RETRIES
        );

        return res.plans;
      },
      PLAN_RETRIES,
      0,
      (error, attempt) => {
        const msg = `[PlanProcedureResults] Attempt ${attempt} failed: ${error.message}`;
        console.error(msg);
        runtime.log.error(msg);
      }
    );

    // Schema requires exactly one plan per procedure label.
    return procedureSteps.map((step) => {
      const match = plans[refLabel(step)]!;
      return {
        path: step.path,
        name: step.name,
        relevance: match.relevance,
        parts: match.requests,
      };
    });
  } catch (error) {
    console.error("[PlanProcedureResults] Error:", error);
    throw error;
  }
}

// ─── procedure-result TEXT rendering ─────────────────────────────────────────

/**
 * Text rendering for procedure results: whole batch of planned `alt`s
 * (all procedures from `render_results`) in ONE LLM call, per
 * `ModalityProvider.render` batch contract. Renders whatever `alt` the
 * plan supplied; case already solved, no blinded view to protect.
 */
export async function renderProcedureResultTexts(
  runtime: GraphRuntime,
  language: Language | undefined,
  contents: string[],
  context?: RequestContext
): Promise<string[]> {
  const schema = z.object({
    texts: z
      .array(z.string().min(1))
      .length(contents.length)
      .describe(
        "Rendered procedure-result text, one per content, in the same order"
      ),
  });

  // User-facing: student reads result text.
  const systemPrompt = buildSystemPrompt(
    language,
    section(
      "Role",
      `You are a medical simulator rendering procedure results for a clinical training simulator.
You will be given one or more contents, each the complete facts of one procedure result to render. Render EXACTLY those facts — you do not decide clinical facts, only wording. A content may be written in a different language than the one you write in; render its meaning.`
    ),

    section(
      "Rules",
      `- Use specific, professional medical terminology.
- Render each content into its own text; invent nothing beyond what the content states, and add no impression, assessment or diagnosis.
- Return exactly ${contents.length} text(s), in the same order as the contents.
- Return ONLY the JSON object, no additional text like prefix or suffix.`
    ),

    section(
      "Output format",
      `Return ONLY a valid JSON object:
${renderSchemaForPrompt(schema)}`
    )
  );

  const userPrompt = buildPrompt(
    section(
      "Contents to render",
      contents.map((content, i) => `### ${i + 1}\n${content}`).join("\n\n")
    )
  );

  console.debug(
    `[RenderProcedureResultTexts] SystemPrompt:\n${systemPrompt}\nUserPrompt:\n${userPrompt}`
  );

  return retry(
    async (attempt: number, previousError?: Error) => {
      const result = await runtime.llm.structured(
        { role: "generator", temperature: "balanced" },
        {
          system: systemPrompt,
          user: userPrompt + errorFeedback(previousError),
        },
        schema,
        context
      );

      console.debug(
        `[RenderProcedureResultTexts] [Attempt ${attempt}] Response:\n`,
        JSON.stringify(result, null, 2)
      );

      return result.texts;
    },
    2,
    0,
    (error, attempt) => {
      const msg = `[RenderProcedureResultTexts] Attempt ${attempt} failed with error: ${error.message}`;
      console.error(msg);
      runtime.log.error(msg);
    }
  );
}
