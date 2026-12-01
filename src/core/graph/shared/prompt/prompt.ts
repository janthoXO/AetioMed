import { stringify as stringifyYaml } from "yaml";
import z from "zod";
import { getRequestContext } from "@/core/graph/utils/context.js";
import type { GraphRuntime } from "@/core/graph/runtime.js";
import {
  promptLanguage,
  type Language,
} from "@/core/graph/shared/domain/Language.js";

/** Joins sections with blank lines, dropping empty/undefined ones. */
export function buildPrompt(...parts: (string | undefined)[]): string {
  return parts.filter((s): s is string => !!s).join("\n\n");
}

/**
 * Final line of the system message, never the user message: constant per
 * language, keeps prompt-cache prefix stable. Second sentence load-bearing:
 * models told to "answer in German" also translate JSON keys/enum members;
 * grammar rejects that but retry costs a call.
 */
function languageDirective(language: string): string {
  const name = promptLanguage(language);
  return `Output language: ${name}.
Write all free-text field VALUES in ${name}.
Field names, enum values and identifiers are fixed by the schema —
reproduce them exactly, untranslated.`;
}

/**
 * `buildPrompt` for a system prompt that writes user-visible text: appends the language directive as
 * the final section when `language` is set and not `"en"`. Internal (English-only) prompts use
 * `buildPrompt` directly.
 */
export function buildSystemPrompt(
  language: Language | undefined,
  ...parts: (string | undefined)[]
): string {
  const directive =
    language && language !== "en" ? languageDirective(language) : undefined;
  return buildPrompt(...parts, directive);
}

/** Request's target language (ALS). Renderers write bytes in it always, sandwich or not (#192). */
export function requestLanguage(): Language | undefined {
  return getRequestContext()?.language;
}

/**
 * Language a user-facing prompt writes in: the runtime's override (sandwich on binds "en" for
 * planners), else the request language bound on ALS.
 */
export function boundLanguage(runtime: GraphRuntime): Language | undefined {
  return runtime.languageOverride ?? getRequestContext()?.language;
}

/** Markdown-headed section; undefined for empty body (composes with `buildPrompt`). */
export function section(
  header: string,
  body: string | undefined
): string | undefined {
  return body ? `## ${header}\n${body}` : undefined;
}

/** Data payload as YAML for prompts. `unknown` input: callers must not pass bytes. */
export function renderForPrompt(value: unknown): string {
  return stringifyYaml(value, { lineWidth: 0 }).trimEnd();
}

/** User instructions as `key: value` lines; undefined when empty. */
export function renderUserInstructions(
  userInstructions: Partial<Record<string, string>> | undefined
): string | undefined {
  if (!userInstructions) return undefined;
  const entries = Object.entries(userInstructions).filter(([, v]) => !!v);
  if (entries.length === 0) return undefined;
  return entries.map(([key, value]) => `${key}: ${value}`).join("\n");
}

// ─── Schema rendering ─────────────────────────────────────────────────────────

/**
 * Literal unions longer than this collapse to `string`; big vocabularies
 * stay out of the schema block, `withStructuredOutput` grammar still enforces them.
 */
const MAX_LITERAL_UNION = 8;

type JsonSchema = {
  type?: string;
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  additionalProperties?: JsonSchema | boolean;
  description?: string;
};

/**
 * Zod schema as commented pseudo-schema for prompts, e.g.:
 *
 *   {
 *     "name": string, // Name of the medical procedure
 *     "relevance": "obligatory" | "optional" | "contraindicated"
 *   }
 *
 * Descriptions come from `.describe()`, so prompt and grammar stay in sync.
 */
export function renderSchemaForPrompt(schema: z.ZodType): string {
  const jsonSchema = z.toJSONSchema(schema, {
    io: "output",
    unrepresentable: "any",
  }) as JsonSchema;
  return renderNode(jsonSchema, "");
}

function renderNode(node: JsonSchema, indent: string): string {
  if (node.const !== undefined) return JSON.stringify(node.const);

  if (node.enum) {
    if (node.enum.length > MAX_LITERAL_UNION) return "string";
    return node.enum.map((v) => JSON.stringify(v)).join(" | ");
  }

  const variants = node.anyOf ?? node.oneOf;
  if (variants) {
    const parts = variants.map((variant) => renderNode(variant, indent));
    if (parts.some((p) => p.includes("\n"))) {
      return parts.join(`\n${indent}// OR\n${indent}`);
    }
    return parts.join(" | ");
  }

  switch (node.type) {
    case "object": {
      const inner = `${indent}  `;
      const properties = Object.entries(node.properties ?? {});
      if (properties.length === 0) {
        // e.g. records: render the value shape against a placeholder key
        if (typeof node.additionalProperties === "object") {
          const value = renderNode(node.additionalProperties, inner);
          return `{\n${inner}"<key>": ${value},\n${inner}...\n${indent}}`;
        }
        return "{ ... }";
      }
      const required = node.required ?? [];
      const lines = properties.map(([key, propNode], i) => {
        const value = renderNode(propNode, inner);
        const comma = i < properties.length - 1 ? "," : "";
        const comment = renderComment(propNode, required.includes(key));
        return `${inner}"${key}": ${value}${comma}${comment}`;
      });
      return `{\n${lines.join("\n")}\n${indent}}`;
    }
    case "array": {
      const item = renderNode(node.items ?? {}, `${indent}  `);
      if (item.includes("\n")) {
        return `[\n${indent}  ${item},\n${indent}  ...\n${indent}]`;
      }
      return `[ ${item}, ... ]`;
    }
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    default:
      return "any";
  }
}

function renderComment(node: JsonSchema, isRequired: boolean): string {
  const notes: string[] = [];
  if (node.enum && node.enum.length > MAX_LITERAL_UNION) {
    notes.push("must be an exact value from the provided list");
  }
  if (node.description) notes.push(node.description);
  if (!isRequired) notes.push("optional");
  return notes.length > 0 ? ` // ${notes.join("; ")}` : "";
}

// ─── Validation-error summarizing ─────────────────────────────────────────────

const MAX_ERROR_ISSUES = 5;
const MAX_ERROR_LENGTH = 500;

type ZodIssueLike = { path?: (string | number)[]; message: string };

/** Condenses LLM structured-output failure into short lines for the retry prompt. */
export function summarizeValidationError(
  error: Error,
  maxLength: number = MAX_ERROR_LENGTH
): string {
  const issues = extractZodIssues(error);
  if (!issues || issues.length === 0) {
    return truncate(error.message, maxLength);
  }

  const lines = issues.slice(0, MAX_ERROR_ISSUES).map((issue) => {
    const path = renderIssuePath(issue.path);
    return path ? `field \`${path}\`: ${issue.message}` : issue.message;
  });
  if (issues.length > MAX_ERROR_ISSUES) {
    lines.push(`… (${issues.length - MAX_ERROR_ISSUES} more issues)`);
  }
  return truncate(lines.join("; "), maxLength);
}

function extractZodIssues(error: Error): ZodIssueLike[] | undefined {
  const direct = (error as { issues?: unknown }).issues;
  if (isIssueArray(direct)) return direct;

  // Message may embed JSON-stringified issues (e.g. OutputParserException).
  // That one quotes the model's reply first (`Text: "…". Error: [issues]`),
  // whose own `[` must not start the slice.
  const marker = error.message.lastIndexOf("Error: [");
  const start =
    marker === -1 ? error.message.indexOf("[") : marker + "Error: ".length;
  const end = error.message.lastIndexOf("]");
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(error.message.slice(start, end + 1));
    if (isIssueArray(parsed)) return parsed;
  } catch {
    // not a JSON issues dump
  }
  return undefined;
}

function isIssueArray(value: unknown): value is ZodIssueLike[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        !!item &&
        typeof item === "object" &&
        typeof (item as ZodIssueLike).message === "string"
    )
  );
}

function renderIssuePath(path: (string | number)[] | undefined): string {
  if (!path || path.length === 0) return "";
  return path.reduce<string>(
    (acc, seg) =>
      typeof seg === "number"
        ? `${acc}[${seg}]`
        : acc
          ? `${acc}.${seg}`
          : String(seg),
    ""
  );
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
}

/**
 * Regenerate (#272) appended to a unit planner's prompt: the unit's current
 * parts (MIME + `alt`, as the case holds them now), the author's request,
 * and the part pointed at. A part path keeps the part count; code holds the
 * rest (`core/regenerate.ts`): only the focused part is rendered.
 */
export function revisionSection(revision: {
  instruction: string;
  current: { type: string; alt: string }[];
  focus?: number | undefined;
  /** Why the previous attempt was rejected. */
  rejected?: string | undefined;
}): string | undefined {
  const parts = revision.current
    .map((p, i) => `${i}. ${p.type}\n   alt: ${p.alt}`)
    .join("\n");
  const focus =
    revision.focus === undefined
      ? `Re-plan this unit to fulfil the request, staying consistent with the outline sections above. A part that needs no change must come back exactly as it is: same position, same kind of part, and its alt copied word for word even if written in another language. Change a part only where its facts or its split must change; a text part stating a fact you change must change with it.`
      : `The request is about part ${revision.focus} only. Plan exactly ${revision.current.length} parts: part ${revision.focus} re-planned to fulfil the request, as the same kind of part (same MIME), staying consistent with the outline sections above; every other part exactly as it is, its alt copied word for word.`;
  return section(
    "Revision request",
    `This unit currently has these parts:\n${parts}\n\nThe case author asks: ${revision.instruction}\n\n${focus}${revision.rejected ? `\n\nYour previous attempt was rejected: ${revision.rejected}` : ""}`
  );
}
