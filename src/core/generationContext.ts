import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";

/**
 * Generation context (#272): a cache, handed out on every response and sent
 * back unread. Never required: every input a call needs is a request field;
 * a call without context (or with a stale or foreign one) only does more work. Each entry carries what it was computed from and is used only
 * where that still matches.
 */
export const GenerationContextSchema = z.object({
  v: z.literal(2),
  /**
   * The plan as a plan-mode reviewer was shown it (`shown`, request
   * language) next to its working-language text (`working`), per segment.
   * A handed-back segment still equal to `shown[i]` is `working[i]`: not
   * translated in again.
   */
  plan: z
    .object({
      language: z.string(),
      shown: z.array(z.string()),
      working: z.array(z.string()),
    })
    .optional(),
});

export type GenerationContext = z.infer<typeof GenerationContextSchema>;

/** Path of a case node (`["procedures", "LP1234-5", 0]`): built, never parsed. */
export type CasePath = (string | number)[];

/** Versioned JSON → gzip → base64. */
export function encodeContext(context: GenerationContext): string {
  return gzipSync(JSON.stringify(context)).toString("base64");
}

/** Inverse of {@link encodeContext}; anything that does not decode is an empty cache. */
export function decodeContext(blob: string | undefined): GenerationContext {
  if (!blob) return { v: 2 };
  try {
    const parsed = GenerationContextSchema.safeParse(
      JSON.parse(gunzipSync(Buffer.from(blob, "base64")).toString("utf8"))
    );
    if (parsed.success) return parsed.data;
  } catch {
    // Not ours, truncated or an older version: ignored, the call does the work.
  }
  return { v: 2 };
}
