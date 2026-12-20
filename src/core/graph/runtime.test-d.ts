/**
 * Compile-time checks of `LlmPort.structured`'s portable-schema guard
 * (`PortableIssue`). Type-checked by `tsc` (`pnpm build`), never run.
 */
import z from "zod";
import type { LlmPort } from "./runtime.js";

declare const llm: LlmPort;
const call = { role: "judge", temperature: "deterministic" } as const;
const prompt = { system: "", user: "" };

const portable = z.object({
  a: z.string().nullable(),
  b: z.array(z.object({ c: z.enum(["x", "y"]) })).min(1),
  d: z.discriminatedUnion("k", [
    z.object({ k: z.literal("p") }),
    z.object({ k: z.literal("q"), n: z.number() }),
  ]),
  dynamic: z.string() as z.ZodTypeAny,
});
const optional = z.object({ a: z.string().optional() });
const nestedDefault = z.object({
  a: z.array(z.object({ b: z.string().default("") })),
});
const record = z.object({ a: z.record(z.string(), z.string()) });
const unionRoot = z.discriminatedUnion("k", [z.object({ k: z.literal("p") })]);
const inUnion = z.object({
  u: z.union([z.object({ a: z.string().optional() }), z.null()]),
});

export function portableSchemaCases() {
  void llm.structured(call, prompt, portable);
  // @ts-expect-error .optional()
  void llm.structured(call, prompt, optional);
  // @ts-expect-error .default(), nested
  void llm.structured(call, prompt, nestedDefault);
  // @ts-expect-error z.record()
  void llm.structured(call, prompt, record);
  // @ts-expect-error non-object root
  void llm.structured(call, prompt, unionRoot);
  // @ts-expect-error inside a union member
  void llm.structured(call, prompt, inUnion);
}
