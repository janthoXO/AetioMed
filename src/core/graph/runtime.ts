import type { z } from "zod";
import type { RequestContext } from "./utils/context.js";
import type { Language } from "@/core/graph/shared/domain/Language.js";
import type {
  AnamnesisCatalog,
  ProcedureCatalog,
  LabelCatalog,
  DiagnosisCatalog,
  OutlineHeadingCatalog,
} from "./catalog/ports.js";

/**
 * Single seam graph construction goes through. Ports captured by closure at
 * graph-assembly time, not node signatures or LangGraph runtime context.
 *
 * `llm` has two independent dimensions: *role* (generator/judge/translator,
 * each configurable) and *temperature* (fixed policy class, see `adapters/ai/llm.ts`).
 */
export interface GraphRuntime {
  llm: LlmPort;
  catalogs: {
    procedures: ProcedureCatalog;
    anamnesis: AnamnesisCatalog;
    labels: LabelCatalog;
    diagnosis: DiagnosisCatalog;
    outlineHeadings: OutlineHeadingCatalog;
  };
  /** info/warn/error — stamps the timestamp (via `clock`) and emits the bus event. */
  log: Logger;
  /** So tests can freeze time. */
  clock: () => Date;
  /** Dice for the case recipe (#216), so tests can seed it. `Math.random` when unset. */
  random?: () => number;
  /**
   * Language user-facing prompts write in (`boundLanguage`), instead of ambient
   * ALS language. Bound at graph-assembly time per compiled
   * variant, never per request. `assembleCaseGraph` sets `"en"` for the
   * generation phase when sandwich compiled in; translate-out uses the
   * unmodified runtime.
   */
  languageOverride?: Language;
}

export const LLM_ROLES = ["generator", "judge", "translator"] as const;
export type LlmRole = (typeof LLM_ROLES)[number];

/** Policy classes, not configuration. See `adapters/ai/llm.ts` for the values. */
export type LlmTemperature = "deterministic" | "balanced" | "creative";

/** "Call the model for this role/temperature, get a schema-valid object back" — the one thing every LLM caller needs. */
export interface LlmPort {
  /**
   * One structured-output call: system + user message, parsed against `schema`. Per-call `context`
   * carries the `llmConfig` override (`ALLOW_LLMS` pick) and the abort signal.
   */
  structured<S extends z.ZodObject>(
    call: {
      role: LlmRole;
      temperature: LlmTemperature;
      /**
       * When true and every array in the schema declares `maxItems`, the loop
       * watchdog allows repeated JSON elements so bounded arrays terminate cleanly
       * (for deduplication on the final retry) while still aborting whitespace
       * runaways and loops inside a single unbounded string field.
       */
      allowBoundedRepeats?: boolean;
    },
    prompt: { system: string; user: string },
    schema: S & PortableCheck<S>,
    context?: RequestContext
  ): Promise<z.output<S>>;
  /** One free-text call (no structured output); returns the message text. */
  text(
    call: { role: LlmRole; temperature: LlmTemperature },
    prompt: { system: string; user: string },
    context?: RequestContext
  ): Promise<string>;
}

type IsAny<T> = 0 extends 1 & T ? true : false;
type PortableError<M extends string> = { readonly __portableSchemaError: M };

/**
 * Compile-time half of the adapter's `portableSchema` check: the first
 * construct in `S` no strict structured-output provider accepts, or `never`.
 * Sees what the type says; a widened (`ZodTypeAny`, `any` shape) part of a
 * dynamically built schema passes here and is checked at runtime instead.
 */
export type PortableIssue<S> =
  IsAny<S> extends true
    ? never
    : S extends z.ZodOptional
      ? PortableError<"use .nullable() instead of .optional()">
      : S extends z.ZodDefault
        ? PortableError<"drop .default(): every property is required">
        : S extends z.ZodRecord
          ? PortableError<"no z.record(): spell the keys out in a z.object">
          : S extends z.ZodObject<infer Shape>
            ? { [K in keyof Shape]: PortableIssue<Shape[K]> }[keyof Shape]
            : S extends z.ZodArray<infer E>
              ? PortableIssue<E>
              : S extends z.ZodNullable<infer E>
                ? PortableIssue<E>
                : S extends z.ZodUnion<infer O>
                  ? PortableIssue<O[number]>
                  : never;

/** `unknown` (no constraint) for a portable schema, else the error to show. */
export type PortableCheck<S> = [PortableIssue<S>] extends [never]
  ? unknown
  : PortableIssue<S>;

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}
