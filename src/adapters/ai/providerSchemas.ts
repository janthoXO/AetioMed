type Json = Record<string, unknown>;

/**
 * Per-provider schema deltas, applied by `getLLM`'s `structuredVia` to the
 * already-checked portable schema (`portableSchema.ts`). Lossless for the
 * parsed result: the port still validates the answer with the zod schema.
 * Ollama (llama.cpp grammar) takes `const` and `oneOf` as they are.
 */

/** Rebuilds every node bottom-up through `fn`. */
function mapSchema(node: Json, fn: (node: Json) => Json): Json {
  const out: Json = { ...node };
  if (out.properties) {
    out.properties = Object.fromEntries(
      Object.entries(out.properties as Record<string, Json>).map(([k, v]) => [
        k,
        mapSchema(v, fn),
      ])
    );
  }
  if (out.items) out.items = mapSchema(out.items as Json, fn);
  for (const key of ["anyOf", "oneOf"] as const)
    if (out[key]) out[key] = (out[key] as Json[]).map((s) => mapSchema(s, fn));
  for (const key of ["$defs", "definitions"] as const) {
    if (out[key]) {
      out[key] = Object.fromEntries(
        Object.entries(out[key] as Record<string, Json>).map(([k, v]) => [
          k,
          mapSchema(v, fn),
        ])
      );
    }
  }
  return fn(out);
}

/** Only `anyOf` is accepted (zod's discriminated unions have disjoint tags, so the two match the same values). */
function oneOfToAnyOf(node: Json): Json {
  if (!("oneOf" in node)) return node;
  const { oneOf, ...rest } = node;
  return { ...rest, anyOf: oneOf };
}

/** OpenAI strict (and vLLM behind the same client): `anyOf` only, every object closed. */
export function openAiSchema(schema: Json): Json {
  return mapSchema(schema, (node) => {
    const out = oneOfToAnyOf(node);
    return out.type === "object" || "properties" in out
      ? { ...out, additionalProperties: false }
      : out;
  });
}

/** Gemini `responseJsonSchema`: no `const`, `anyOf` only. */
export function googleSchema(schema: Json): Json {
  return mapSchema(schema, (node) => {
    const out = oneOfToAnyOf(node);
    if (!("const" in out)) return out;
    const { const: value, ...rest } = out;
    return { ...rest, enum: [value] };
  });
}
