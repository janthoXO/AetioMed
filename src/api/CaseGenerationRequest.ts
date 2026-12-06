import {
  AllGenerationFlags,
  GenerationFlagSchema,
} from "@/core/graph/shared/domain/GenerationFlags.js";
import { ICDCodeSchema } from "@/core/graph/shared/domain/Diagnosis.js";
import { makeLanguageSchema } from "@/core/graph/shared/domain/Language.js";
import { DifficultySchema } from "@/core/graph/shared/domain/Difficulty.js";
import { z } from "zod/v4";
import { UserInstructionsSchema } from "@/core/graph/shared/domain/UserInstructions.js";
import type { Config } from "@/core/graph/config.js";
import { PatientSchema } from "@/core/graph/shared/domain/Patient.js";
import { LLMConfigSchema } from "@/core/graph/shared/domain/LLMConfig.js";
import { JobIdSchema } from "./JobId.js";
import { RunModeSchema } from "@/core/graph/shared/domain/RunMode.js";
import { RecipeSchema } from "@/core/graph/02-plan/02-outline/recipe.js";
import {
  isCanonicalShape,
  OutlineSegmentsSchema,
} from "@/core/graph/shared/outline/segments.js";

/**
 * Request schemas depend on configured `LANGUAGES` and global LLM (`config.llm`),
 * so built from resolved graph config (`GraphAppContext.config`), not module scope.
 */
function sharedFields(config: Config) {
  return {
    jobId: JobIdSchema.optional(),
    icd: ICDCodeSchema.optional().describe(
      "ICD-11 code: a stem code ('CA40.Z') or a post-coordinated cluster ('CA40.Z&XB22'). With " +
        "ICD configured ('ICD' in /api/features) it alone identifies the diagnosis and wins over " +
        "'diagnosis', and a cluster ICD rejects is a 400; without, it rides along unchecked."
    ),
    diagnosis: z
      .string()
      .optional()
      .describe(
        "Diagnosis name, in the request language. Required without ICD; with ICD it must match " +
          "an ICD-11 title or synonym exactly."
      ),
    generationFlags: z
      .array(GenerationFlagSchema)
      // `.min(1)` mirrors `CaseGenerationStateSchema`: `[]` is 400, not 500 from graph.
      .min(1, "generationFlags must name at least one field to generate")
      .default(AllGenerationFlags)
      .describe("Generation flags to specify case fields to generate"),
    // Checked against configured `LANGUAGES` here: unsupported language is 400, not 500.
    language: makeLanguageSchema(config.LANGUAGES)
      .default("en")
      .describe(
        `Language to generate the case in. One of: ${config.LANGUAGES.join(", ")}. Defaults to 'en'.`
      ),
    difficulty: DifficultySchema.optional().describe(
      "How unclear the diagnosis should be to a student working through the case. " +
        "'easy' features a clean, classic subset of symptoms with definitive procedure " +
        "results; 'medium' adds distractor symptoms from other diseases and minor/borderline " +
        "changes in procedure results; 'hard' presents an atypical case with omitted " +
        "hallmark symptoms and ambiguous procedure results. Defaults to 'medium'."
    ),
    llmConfig: LLMConfigSchema.optional().describe(
      "Optional per-request model selection for the LLM used in case " +
        "generation. Applies to all internal roles (generator/judge/" +
        "translator) uniformly — per-role overrides are not supported in " +
        "the request body."
    ),
  };
}

const index = z.number().int().min(0);
/** A procedure leaf: its catalogue `code`, or its `order` without one (freeform). */
const procedure = z.union([z.string(), index]);

/**
 * What to regenerate (#272), an array built and never parsed (a category
 * may contain any character): field, unit (anamnesis category as in the
 * case, procedure `code` or `order`), part (index in the unit's parts).
 */
export const CasePathSchema = z.union([
  z.tuple([GenerationFlagSchema]),
  z.tuple([z.literal("chiefComplaint"), index]),
  z.tuple([z.literal("anamnesis"), z.string()]),
  z.tuple([z.literal("anamnesis"), z.string(), index]),
  z.tuple([z.literal("procedures"), procedure]),
  z.tuple([z.literal("procedures"), procedure, index]),
]);

const instruction = z
  .string()
  .trim()
  .min(1)
  .max(4_000)
  .optional()
  .describe(
    "Refine: what to change, in the request language. Absent: reroll, an alternative from the same inputs."
  );

export const RegenerateSchema = z.object({ path: CasePathSchema, instruction });
export type Regenerate = z.infer<typeof RegenerateSchema>;

/** A part as the case holds it now: its MIME and its `alt` (request language). */
const CurrentPartsSchema = z
  .array(z.object({ type: z.string(), alt: z.string() }))
  .min(1);

/**
 * What a refine rewrites, text only: the units under the regenerated paths,
 * as the client holds them (proposal or saved case).
 */
export const TargetSchema = z.object({
  patient: PatientSchema.optional(),
  chiefComplaint: CurrentPartsSchema.optional(),
  anamnesis: z
    .array(z.object({ category: z.string(), parts: CurrentPartsSchema }))
    .optional(),
  procedures: z
    .array(
      z.object({
        code: procedure.describe(
          "As in the path: catalogue `code`, or `order`"
        ),
        name: z.string(),
        parts: CurrentPartsSchema,
      })
    )
    .optional(),
});
export type Target = z.infer<typeof TargetSchema>;

/**
 * Everything a field planner reads besides its target, one text per case
 * field: whatever the client has (a proposal's value, a plan section, the
 * saved field). Absent is empty: no context. Each planner reads only its own
 * and Patient; the result planner `procedures` (#215).
 */
export const SectionsSchema = z.object({
  patient: z.string().optional(),
  chiefComplaint: z.string().optional(),
  anamnesis: z.string().optional(),
  procedures: z.string().optional(),
});

const planSchema = OutlineSegmentsSchema.refine(isCanonicalShape, {
  message:
    "A plan must alternate editable and fixed segments, starting and ending with an editable one",
});

/** LLM and diagnosis rules shared by every action. */
function withRules<
  T extends z.ZodType<{
    llmConfig?: unknown;
    icd?: unknown;
    diagnosis?: unknown;
  }>,
>(schema: T, config: Config, icd: boolean) {
  return (
    schema
      .refine((data) => !(data.llmConfig && config.llm), {
        message: "LLM config is not allowed when a global LLM is configured",
        path: ["llmConfig"],
      })
      .refine((data) => data.llmConfig || config.llm, {
        message: "LLM config is required when no global LLM is configured",
        path: ["llmConfig"],
      })
      // ICD configured: a code alone resolves. Without ICD only a name does (#238).
      .refine((data) => (icd && data.icd) || data.diagnosis, {
        message: icd
          ? "Either 'icd' or 'diagnosis' must be provided"
          : "'diagnosis' is required: no ICD API is configured to resolve 'icd'",
        path: icd ? ["icd"] : ["diagnosis"],
      })
  );
}

function makeActions(config: Config) {
  const { generationFlags, ...shared } = sharedFields(config);
  const base = {
    ...shared,
    context: z
      .string()
      .optional()
      .describe(
        "Opaque cache from an earlier response, sent back unread. Optional: " +
          "without it (or with a stale one) the call only does more work."
      ),
  };
  return z.discriminatedUnion("action", [
    z.object({
      ...base,
      action: z.literal("generate"),
      generationFlags,
      userInstructions: UserInstructionsSchema.optional(),
      mode: RunModeSchema.default("normal").describe(
        "'normal' generates the case end to end. 'plan' stops once the " +
          "plan exists and returns it in the request language for review."
      ),
    }),
    z.object({
      ...base,
      action: z.literal("acceptPlan"),
      generationFlags,
      plan: planSchema.describe(
        "The plan to generate the case from, as returned, possibly edited. Fixed segments unchanged."
      ),
    }),
    z.object({
      ...base,
      action: z.literal("refinePlan"),
      plan: planSchema.describe("The plan as the reviewer has it now."),
      section: index.describe(
        "The section to refine: index of its fixed heading segment."
      ),
      instruction,
      userInstructions: UserInstructionsSchema.optional().describe(
        "The generate call's instructions: the refine keeps their intent."
      ),
      recipe: RecipeSchema.optional().describe(
        "The plan's recipe as returned with it: the judge holds the refine to it. Absent: not checked."
      ),
    }),
    z.object({
      ...base,
      action: z.literal("refineField"),
      regenerate: z
        .array(RegenerateSchema)
        .min(1)
        .max(20)
        .describe("Paths to regenerate; entries run concurrently."),
      target: TargetSchema.optional().describe(
        "The units under the paths as they are now. Required for a refine and " +
          "for any unit or part path; a field path without instruction and " +
          "without target is generated from its own section."
      ),
      sections: SectionsSchema.default({}),
    }),
  ]);
}

/**
 * One schema for every action, discriminated by `action`. Parser for both
 * transports and the exported contract.
 */
export function makeCaseGenerationRequestSchema(
  config: Config,
  { icd }: { icd: boolean }
) {
  return withRules(makeActions(config), config, icd);
}

export type CaseGenerationRequestSchema = ReturnType<
  typeof makeCaseGenerationRequestSchema
>;
export type CaseGenerationRequest = z.output<ReturnType<typeof makeActions>>;
export type RequestOf<A extends CaseGenerationRequest["action"]> = Extract<
  CaseGenerationRequest,
  { action: A }
>;
