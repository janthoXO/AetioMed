import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import createCasesRouter from "@/transports/rest/routes/cases.router.js";
import type { GraphAppContext } from "@/core/graph/appContext.js";
import { ConfigSchema } from "@/core/graph/config.js";
import {
  buildAsyncApi,
  buildOpenApi,
  GENERATION_ROUTES,
} from "./contractDocs.js";

type Layer = { route?: { path: string; methods: Record<string, boolean> } };

describe("contract tables", () => {
  it("openapi's generation routes are exactly the routes the cases router registers", () => {
    const graph = {
      config: ConfigSchema.parse({ LLM_PROVIDER: "ollama", LLM_MODEL: "x" }),
    } as GraphAppContext;
    const router = createCasesRouter(
      graph,
      {} as never,
      {} as never,
      {} as never
    );
    const registered = (router.stack as Layer[])
      .filter((l) => l.route && !l.route.path.includes(":"))
      .flatMap((l) =>
        Object.keys(l.route!.methods).map(
          (m) => `${m} /api/cases${l.route!.path}`
        )
      )
      .sort();

    const documented = Object.entries(buildOpenApi().paths)
      .filter(([path]) => path.startsWith("/api/cases/generation"))
      .flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m} ${path}`))
      .sort();

    expect(documented).toEqual(registered);
    expect(Object.keys(GENERATION_ROUTES)).toHaveLength(registered.length);
  });

  it("every payload $ref points at a schema file the exporter writes", () => {
    const refs = [
      ...JSON.stringify([buildOpenApi(), buildAsyncApi()]).matchAll(
        /\.\/(\w+)\.schema\.json/g
      ),
    ].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    // contracts/ is exported by `pnpm contracts:export` (CI checks it is current).
    for (const name of new Set(refs)) {
      expect(existsSync(`contracts/${name}.schema.json`), name).toBe(true);
    }
  });
});
