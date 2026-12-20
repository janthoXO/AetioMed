type Json = Record<string, unknown>;

/**
 * Checks a JSON Schema against what every structured-output provider accepts
 * in strict mode (OpenAI, Gemini, Ollama/llama.cpp, vLLM, Anthropic) and
 * strips `$schema`. Throws, naming the path, on what an LLM schema must not
 * use; rewrites nothing else. Provider-specific rewrites (`const`, `oneOf`,
 * closing objects) are that provider's delta, see `providerSchemas.ts`.
 *
 * - object root (OpenAI)
 * - no open-keyed object (record): strict mode cannot express it, so an LLM
 *   schema spells its keys out
 * - every property required (OpenAI, DeepSeek strict): `.nullable()`, never
 *   `.optional()`
 * - no `default` (OpenAI strict rejects it; redundant with every property
 *   required)
 *
 * Static schemas are already rejected at compile time (`PortableIssue`,
 * `core/graph/runtime.ts`); this is the net for dynamically built ones.
 */
export function portableSchema(schema: Json): Json {
  const root = { ...schema };
  delete root.$schema;
  if (root.type !== "object" || "anyOf" in root || "oneOf" in root) {
    throw new Error(
      "LLM output schema root must be an object (OpenAI strict): wrap a union or array in z.object"
    );
  }
  check(root, "(root)");
  return root;
}

function check(node: Json, path: string): void {
  if ("default" in node) {
    throw new Error(
      `LLM output schema has a default at ${path}; strict structured output rejects it — drop .default(), every property is required anyway`
    );
  }
  if (node.type === "object" || "properties" in node) {
    if (
      "propertyNames" in node ||
      "patternProperties" in node ||
      (node.additionalProperties !== undefined &&
        node.additionalProperties !== false)
    ) {
      throw new Error(
        `LLM output schema has an open-keyed object (record) at ${path}; strict structured output needs every key spelled out — build a z.object from the known keys`
      );
    }
    const required = new Set((node.required as string[] | undefined) ?? []);
    const optional = Object.keys(node.properties ?? {}).filter(
      (k) => !required.has(k)
    );
    if (optional.length > 0) {
      throw new Error(
        `LLM output schema has optional field(s) ${optional.join(", ")} at ${path}; strict structured output needs every property required — use .nullable() instead of .optional()`
      );
    }
  }
  forEachChild(node, path, check);
}

/** Every subschema of `node` with its path: properties, items, unions, defs. */
function forEachChild(
  node: Json,
  path: string,
  fn: (child: Json, path: string) => void
): void {
  for (const [k, v] of Object.entries(
    (node.properties ?? {}) as Record<string, Json>
  ))
    fn(v, `${path}.${k}`);
  if (node.items) fn(node.items as Json, `${path}[]`);
  for (const key of ["anyOf", "oneOf"] as const)
    ((node[key] ?? []) as Json[]).forEach((s, i) => fn(s, `${path}|${i}`));
  for (const key of ["$defs", "definitions"] as const)
    for (const [k, v] of Object.entries(
      (node[key] ?? {}) as Record<string, Json>
    ))
      fn(v, `${key}.${k}`);
}
