// Writes the API's JSON Schemas to contracts/, for clients to generate their types from.
// Zod stays the source of truth; rerun after changing a wire schema.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { ConfigSchema } from "@/core/graph/config.js";
import {
  CancelReplySchema,
  CaseGenerationResponseSchema,
  ErrorResponseSchema,
  HealthSchema,
  JobStatusReplySchema,
  makeCaseGenerationRequestSchemas,
  ACTIONS,
} from "@/api/index.js";
import { REQUEST_DTO, buildAsyncApi, buildOpenApi } from "./contractDocs.js";
import { PlanPayloadSchema } from "@/core/caseGenerationService.js";
import {
  JobAcceptedEventSchema,
  JobCompleteEventSchema,
  LabelEventSchema,
} from "@/core/jobEvents/index.js";
import { GraphStructureSchema } from "@/core/graph/structure.js";
import {
  AllowedLlmsSchema,
  FeaturesSchema,
  ProcedureCatalogSchema,
} from "@/core/readModel.js";

// Only LANGUAGES shapes the contract (the `language` enum); the LLM fallback just lets this run without .env.
const config = ConfigSchema.parse({
  LLM_PROVIDER: "ollama",
  LLM_MODEL: "contract",
  ...process.env,
});

// name -> [schema, where it travels]
// One request DTO per action; `icd` only picks a refine's message/path, which JSON Schema does not carry.
const requestSchemas = makeCaseGenerationRequestSchemas(config, { icd: false });
const contracts: Record<string, [z.ZodType, string]> = {
  ...Object.fromEntries(
    ACTIONS.map((a) => [
      REQUEST_DTO[a],
      [
        requestSchemas[a],
        `Body of the \`${a}\` action: see openapi.json for its REST route, asyncapi.json for its NATS subject (jobId required there).`,
      ] as [z.ZodType, string],
    ])
  ),
  CaseGenerationResponse: [
    CaseGenerationResponseSchema,
    "Case or error: a generation route's 200 / SSE `event: result`; NATS cases.result.<jobId>.",
  ],
  ErrorResponse: [
    ErrorResponseSchema,
    "Every REST error status; SSE `event: error`.",
  ],
  PlanPayload: [
    PlanPayloadSchema,
    "Plan-mode a generation route's 200; SSE `event: plan`; NATS cases.plan.<jobId>.",
  ],
  JobAcceptedEvent: [
    JobAcceptedEventSchema,
    "SSE `event: accepted` on a generation route; NATS cases.progress.<jobId>.accepted.",
  ],
  LabelEvent: [
    LabelEventSchema,
    "SSE `event: label`; NATS cases.progress.<jobId>.label.",
  ],
  JobCompleteEvent: [
    JobCompleteEventSchema,
    "SSE `event: complete` on GET /api/cases/:jobId/labels; NATS cases.progress.<jobId>.complete.",
  ],
  JobStatusReply: [JobStatusReplySchema, "NATS cases.status.<jobId> reply."],
  CancelReply: [CancelReplySchema, "NATS cases.cancel.<jobId> reply."],
  ProcedureCatalog: [
    ProcedureCatalogSchema,
    "GET /api/procedures; NATS catalog.procedures.",
  ],
  Features: [FeaturesSchema, "GET /api/features; NATS meta.features."],
  AllowedLlms: [
    AllowedLlmsSchema,
    "GET /api/allowedLlms; NATS meta.allowedLlms.",
  ],
  GraphStructure: [GraphStructureSchema, "GET /api/graph; NATS meta.graph."],
  Health: [HealthSchema, "GET /api/health."],
};

// Wipe first: a removed contract must not linger.
rmSync("contracts", { recursive: true, force: true });
mkdirSync("contracts");
for (const [name, [schema, description]] of Object.entries(contracts)) {
  // Request: "input" — what a client sends, defaulted fields optional. Rest: what the server sends.
  const io = name.endsWith("Request") ? "input" : "output";
  writeFileSync(
    `contracts/${name}.schema.json`,
    JSON.stringify(
      { title: name, description, ...z.toJSONSchema(schema, { io }) },
      null,
      2
    ) + "\n"
  );
}

for (const [file, doc] of [
  ["openapi.json", buildOpenApi()],
  ["asyncapi.json", buildAsyncApi()],
] as const) {
  writeFileSync(`contracts/${file}`, JSON.stringify(doc, null, 2) + "\n");
}
