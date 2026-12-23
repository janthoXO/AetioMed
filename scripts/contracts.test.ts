// Drift check: the handwritten contracts/openapi.yaml and asyncapi.yaml must list exactly
// the routes and subjects the code serves, and `$ref` the generated *.schema.json files.
import { readdirSync, readFileSync } from "node:fs";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { ACTIONS } from "@/api/index.js";
import { createRestApp } from "@/transports/rest/index.js";
import {
  createJobEventChannel,
  createLocalJobDirectory,
  type JobEventType,
} from "@/core/jobEvents/index.js";
import { createReadModel } from "@/core/readModel.js";
import type { GraphAppContext } from "@/core/graph/appContext.js";
import type { CaseGenerationService } from "@/core/caseGenerationService.js";
import {
  CATALOG_PROCEDURES_SUBJECT,
  META_ALLOWED_LLMS_SUBJECT,
  META_FEATURES_SUBJECT,
  META_GRAPH_SUBJECT,
  cancelSubject,
  planSubject,
  progressSubject,
  requestSubject,
  resultSubject,
  statusSubject,
} from "@/transports/nats/subjects.js";

const read = (f: string) => parse(readFileSync(`contracts/${f}`, "utf8"));
const openapi = read("openapi.yaml");
const asyncapi = read("asyncapi.yaml");
const schemas = readdirSync("contracts").filter((f) =>
  f.endsWith(".schema.json")
);

const METHODS = ["get", "post", "put", "patch", "delete"];
const set = (xs: string[]) => [...new Set(xs)].sort();

// Express 5 keeps no mount prefix on a layer, so record it as routers are mounted.
function realRoutes(): string[] {
  const proto = Object.getPrototypeOf(Object.getPrototypeOf(express.Router()));
  const prefixes = new WeakMap<object, string>();
  const use = proto.use;
  proto.use = function (this: unknown, ...args: unknown[]) {
    if (typeof args[0] === "string" && typeof args[1] === "function")
      prefixes.set(args[1], args[0]);
    return use.apply(this, args);
  };
  let app: express.Express;
  try {
    const graph = {
      config: { llm: {}, LANGUAGES: ["en"] },
      runtime: {},
    } as unknown as GraphAppContext;
    const features = new Set(["REST"]);
    const jobEvents = createJobEventChannel();
    const service = {
      generate: vi.fn(),
      cancel: vi.fn(),
    } as unknown as CaseGenerationService;
    app = createRestApp({
      graph,
      service,
      jobEvents,
      directory: createLocalJobDirectory(jobEvents, service.cancel),
      readModel: createReadModel(graph, features),
      features,
    });
  } finally {
    proto.use = use;
  }
  const out: string[] = [];
  type Layer = {
    route?: { path: string; methods: Record<string, boolean> };
    handle: { stack?: Layer[] };
  };
  const walk = (stack: Layer[], base: string) => {
    for (const l of stack) {
      if (l.route) {
        for (const m of Object.keys(l.route.methods))
          out.push(`${m.toUpperCase()} ${base}${l.route.path}`);
      } else if (l.handle.stack) {
        walk(l.handle.stack, base + (prefixes.get(l.handle) ?? ""));
      }
    }
  };
  walk(app.router.stack as Layer[], "");
  return out.map((r) => {
    const [m, p] = r.split(" ") as [string, string];
    const path = p.replace(/\/+/g, "/").replace(/(.)\/$/, "$1");
    return `${m} ${path.replace(/:(\w+)/g, "{$1}")}`;
  });
}

// Every JobEventType, exhaustive at compile time.
const EVENT_TYPES = Object.keys({
  accepted: 1,
  label: 1,
  complete: 1,
} satisfies Record<JobEventType, 1>) as JobEventType[];

const refsOf = (node: unknown): string[] =>
  node && typeof node === "object"
    ? Object.entries(node).flatMap(([k, v]) =>
        k === "$ref" && typeof v === "string" && v.startsWith("./")
          ? [v]
          : refsOf(v)
      )
    : [];

describe("contracts drift", () => {
  it("openapi.yaml paths equal the Express route table", () => {
    const contract = Object.entries(openapi.paths).flatMap(([p, item]) =>
      Object.keys(item as object)
        .filter((m) => METHODS.includes(m))
        .map((m) => `${m.toUpperCase()} ${p}`)
    );
    expect(set(contract)).toEqual(set(realRoutes()));
  });

  it("asyncapi.yaml channel addresses equal the NATS subjects", () => {
    const j = "{jobId}";
    const real = [
      ...ACTIONS.map(requestSubject),
      resultSubject(j),
      planSubject(j),
      ...EVENT_TYPES.map((t) => progressSubject(j, t)),
      cancelSubject(j),
      statusSubject(j),
      CATALOG_PROCEDURES_SUBJECT,
      META_FEATURES_SUBJECT,
      META_ALLOWED_LLMS_SUBJECT,
      META_GRAPH_SUBJECT,
    ];
    // A `{type}` token expands to its parameter's enum.
    const contract = Object.values<{
      address: string;
      parameters?: { type?: { enum: string[] } };
    }>(asyncapi.channels).flatMap((c) =>
      c.parameters?.type
        ? c.parameters.type.enum.map((t) => c.address.replace("{type}", t))
        : [c.address]
    );
    expect(set(contract)).toEqual(set(real));
  });

  it("every $ref resolves, and no generated schema is orphaned", () => {
    const refs = [...refsOf(openapi), ...refsOf(asyncapi)].map((r) =>
      r.slice(2)
    );
    expect(set(refs.filter((r) => !schemas.includes(r)))).toEqual([]);
    expect(set(schemas.filter((s) => !refs.includes(s)))).toEqual([]);
  });

  it("each action's request body is its own request schema", () => {
    const dto = (a: string) =>
      `./${a[0]!.toUpperCase()}${a.slice(1)}Request.schema.json`;
    const ops = Object.values<Record<string, { operationId?: string }>>(
      openapi.paths
    ).flatMap((item) => Object.values(item));
    for (const a of ACTIONS) {
      const op = ops.find((o) => o.operationId === a);
      expect(op, `openapi operation ${a}`).toBeDefined();
      expect(refsOf((op as { requestBody?: unknown }).requestBody)).toEqual([
        dto(a),
      ]);
      const msg = Object.values<{ address: string }>(asyncapi.channels).find(
        (c) => c.address === requestSubject(a)
      );
      expect(refsOf(msg)).toEqual([dto(a)]);
    }
  });
});
