// Builds contracts/openapi.json and contracts/asyncapi.json from small tables.
// Payloads are `$ref`s to the sibling *.schema.json files exportContracts.ts
// writes from the Zod schemas, so a schema is described once. Subjects and
// the action names come from the constants the transports use: no drift.
import { ACTIONS, type Action } from "@/api/index.js";
import type { JobEventType } from "@/core/jobEvents/index.js";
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

/** Request DTO (schema file name) of each action. */
export const REQUEST_DTO: Record<Action, string> = {
  generate: "GenerateRequest",
  acceptPlan: "AcceptPlanRequest",
  refinePlan: "RefinePlanRequest",
  refineField: "RefineFieldRequest",
};

/** REST route of each action, under /api/cases: the resource in the URL, the verb is the method. */
export const GENERATION_ROUTES: Record<
  Action,
  { method: "post" | "patch"; path: string; summary: string }
> = {
  generate: {
    method: "post",
    path: "/api/cases/generation",
    summary: "Generate a case, or (mode plan) only its plan",
  },
  acceptPlan: {
    method: "post",
    path: "/api/cases/generation/plan",
    summary: "Generate the case from a reviewed plan",
  },
  refinePlan: {
    method: "patch",
    path: "/api/cases/generation/plan",
    summary: "Refine one section of a plan",
  },
  refineField: {
    method: "patch",
    path: "/api/cases/generation",
    summary: "Regenerate or refine fields, units or parts of a case",
  },
};

const ref = (name: string) => ({ $ref: `./${name}.schema.json` });
const content = (name: string) => ({
  "application/json": { schema: ref(name) },
});
const error = (description: string) => ({
  description,
  content: content("ErrorResponse"),
});
const jobIdParam = {
  name: "jobId",
  in: "path",
  required: true,
  schema: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
};

const SSE_EVENTS =
  "Streamed when the request sends `Accept: text/event-stream`. Events: `accepted` " +
  "(JobAcceptedEvent, before any node runs), `label` (LabelEvent), `plan` (PlanPayload, as soon " +
  "as a plan exists; a plan-mode stream ends with it), then `result` (CaseGenerationResponse) or " +
  "`error` (ErrorResponse). A `: ping` comment is sent every 15 s. A client disconnect cancels the job.";

function generationOperation(action: Action) {
  const r = GENERATION_ROUTES[action];
  return {
    operationId: action,
    summary: r.summary,
    description:
      "One route per action; the body is that action's DTO and carries no action field. " +
      "Same handler for all four: `Accept: application/json` (default) blocks and answers once.",
    requestBody: { required: true, content: content(REQUEST_DTO[action]) },
    responses: {
      "200": {
        description: "The case, or a plan (plan-mode generate, refinePlan).",
        content: {
          "application/json": {
            schema: {
              oneOf: [ref("CaseGenerationResponse"), ref("PlanPayload")],
            },
          },
          "text/event-stream": {
            schema: { type: "string", description: SSE_EVENTS },
          },
        },
      },
      "400": error(
        "INVALID_REQUEST_BODY, INVALID_CONTEXT, diagnosis not found"
      ),
      "409": error("JOB_ALREADY_ACTIVE or JOB_ALREADY_COMPLETED"),
      "422": error("UNCHANGED: a refine produced nothing different"),
      "499": { description: "Cancelled; no body." },
      "500": error("Generation failed"),
      "503": error("ICD_UNAVAILABLE or MODEL_UNREACHABLE"),
    },
  };
}

type Operation = Record<string, unknown>;

export function buildOpenApi() {
  const paths: Record<string, Record<string, Operation>> = {};
  for (const action of ACTIONS) {
    const { method, path } = GENERATION_ROUTES[action];
    (paths[path] ??= {})[method] = generationOperation(action);
  }
  const get = (name: string, summary: string) => ({
    get: {
      summary,
      responses: { "200": { description: name, content: content(name) } },
    },
  });
  paths["/api/cases/{jobId}"] = {
    delete: {
      operationId: "cancel",
      summary: "Cancel a job on any replica",
      parameters: [jobIdParam],
      responses: {
        "204": { description: "Cancelled." },
        "400": error("INVALID_JOB_ID"),
        "404": error(
          "NOT_FOUND: no active generation (never started or finished)"
        ),
        "504": error("UPSTREAM_TIMEOUT: the owning replica did not answer"),
      },
    },
  };
  paths["/api/cases/{jobId}/labels"] = {
    get: {
      operationId: "labels",
      summary: "Watch a job's progress (SSE)",
      description:
        "Events: `connected`, `label` (LabelEvent), `complete` (JobCompleteEvent). Never carries the case.",
      parameters: [jobIdParam],
      responses: {
        "200": {
          description: "Event stream.",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
        "400": error("INVALID_JOB_ID"),
        "404": error("NOT_FOUND: no job with this jobId"),
        "504": error("UPSTREAM_TIMEOUT"),
      },
    },
  };
  paths["/api/procedures"] = get("ProcedureCatalog", "Procedure catalogue");
  paths["/api/features"] = get("Features", "Enabled features");
  paths["/api/allowedLlms"] = get("AllowedLlms", "Allowed LLMs");
  paths["/api/graph"] = get("GraphStructure", "Compiled graph topology");
  paths["/api/health"] = get("Health", "Liveness");

  return {
    openapi: "3.1.0",
    info: {
      title: "AetioMed REST API",
      version: "1.0.0",
      description:
        "Generated by scripts/exportContracts.ts from the Zod schemas; do not edit.",
    },
    paths,
  };
}

const message = (
  name: string,
  payload: string | undefined,
  description?: string
) => ({
  name,
  ...(description && { description }),
  ...(payload && { payload: ref(payload) }),
});
const jobParam = { jobId: { description: "Client job id" } };

export function buildAsyncApi() {
  const channels: Record<string, unknown> = {};
  const operations: Record<string, unknown> = {};
  const channel = (
    key: string,
    address: string,
    description: string,
    messages: Record<string, unknown>,
    parameters?: Record<string, unknown>
  ) => {
    channels[key] = {
      address,
      description,
      messages,
      ...(parameters && { parameters }),
    };
  };
  const op = (
    key: string,
    action: "send" | "receive",
    channelKey: string,
    extra: object = {}
  ) => {
    operations[key] = {
      action,
      channel: { $ref: `#/channels/${channelKey}` },
      ...extra,
    };
  };

  for (const action of ACTIONS) {
    channel(
      `request_${action}`,
      requestSubject(action),
      "JetStream stream CASE_REQUESTS (workqueue), durable pull consumer; ack after the output is published. " +
        "Body is the action's DTO, jobId required; the action is the subject's last token.",
      {
        [REQUEST_DTO[action]]: message(
          REQUEST_DTO[action],
          REQUEST_DTO[action]
        ),
      }
    );
    op(action, "receive", `request_${action}`);
  }
  channel(
    "result",
    resultSubject("{jobId}"),
    "JetStream stream CASE_RESULTS (limits, 1 h), replayable by any consumer.",
    {
      CaseGenerationResponse: message(
        "CaseGenerationResponse",
        "CaseGenerationResponse"
      ),
    },
    jobParam
  );
  op("publishResult", "send", "result");
  channel(
    "plan",
    planSubject("{jobId}"),
    "JetStream stream CASE_PLANS (limits, 1 h). Plan-mode stop, or a normal-mode job's plan on the way to its result.",
    { PlanPayload: message("PlanPayload", "PlanPayload") },
    jobParam
  );
  op("publishPlan", "send", "plan");
  channel(
    "progress",
    progressSubject("{jobId}", "{type}" as JobEventType),
    "Core NATS, ephemeral fan-out (no persistence). The last token is the event type.",
    {
      accepted: message("accepted", "JobAcceptedEvent"),
      label: message("label", "LabelEvent"),
      complete: message("complete", "JobCompleteEvent"),
    },
    { ...jobParam, type: { enum: ["accepted", "label", "complete"] } }
  );
  op("publishProgress", "send", "progress");

  const rpc = (
    key: string,
    address: string,
    description: string,
    reply: string,
    params?: object,
    request?: string
  ) => {
    channel(
      key,
      address,
      description,
      { request: message("request", request), reply: message("reply", reply) },
      params as Record<string, unknown> | undefined
    );
    op(key, "receive", key, {
      reply: {
        channel: { $ref: `#/channels/${key}` },
        messages: [{ $ref: `#/channels/${key}/messages/reply` }],
      },
    });
  };
  rpc(
    "cancel",
    cancelSubject("{jobId}"),
    "Core NATS request/reply, answered only by the replica that owns the job; no responders = unknown or finished. Empty request.",
    "CancelReply",
    jobParam
  );
  rpc(
    "status",
    statusSubject("{jobId}"),
    "Core NATS request/reply, answered by the owner while the job runs and for the tombstone window after; no responders = unknown. Empty request.",
    "JobStatusReply",
    jobParam
  );
  const meta =
    "Core NATS request/reply (@nats-io/services, service aetiomed). Empty request.";
  rpc(
    "catalogProcedures",
    CATALOG_PROCEDURES_SUBJECT,
    meta,
    "ProcedureCatalog"
  );
  rpc("metaFeatures", META_FEATURES_SUBJECT, meta, "Features");
  rpc("metaAllowedLlms", META_ALLOWED_LLMS_SUBJECT, meta, "AllowedLlms");
  rpc("metaGraph", META_GRAPH_SUBJECT, meta, "GraphStructure");

  return {
    asyncapi: "3.0.0",
    info: {
      title: "AetioMed NATS API",
      version: "1.0.0",
      description:
        "Generated by scripts/exportContracts.ts from the Zod schemas; do not edit.",
    },
    defaultContentType: "application/json",
    channels,
    operations,
  };
}
