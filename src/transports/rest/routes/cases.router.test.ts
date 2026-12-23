// `POST /api/cases/generation` as a stream: content negotiation on one route,
// `event: accepted` before any node runs, heartbeat independent of label
// cadence, body-level `jobId`, duplicate jobId → 409 on either path without
// a second generation. Real wiring over real HTTP (`127.0.0.1:0`, global
// `fetch`, no supertest), like `labels.router.test.ts`.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestApp } from "../index.js";
import { createReadModel } from "@/core/readModel.js";
import { EventBus } from "@/core/event-bus.js";
import {
  createJobEventChannel,
  createLocalJobDirectory,
  type JobDirectory,
  type JobEventChannel,
} from "@/core/jobEvents/index.js";
import { wireLabels } from "@/core/jobEvents/labels.js";
import { InMemoryLabelCatalog } from "@/adapters/catalog/labels/index.js";
import {
  createCaseGenerationService,
  type CaseGenerationService,
} from "@/core/caseGenerationService.js";
import { createTraceNode } from "@/core/graph/utils/nodeWrapper.js";
import { getRequestContext } from "@/core/graph/utils/context.js";
import { AppError } from "@/core/graph/errors/AppError.js";
import { CaseGenerationResponseSchema } from "@/api/index.js";
import type { GraphAppContext } from "@/core/graph/appContext.js";
import type { Case } from "@/core/graph/shared/domain/Case.js";
import { planAndRenderFrom } from "@/testing/graphFakes.js";
import type { GenerateCaseFn } from "@/core/graph/appContext.js";

// Same shape as `fakeGraph` in `caseGenerationService.test.ts`, plus
// `MAX_CONTENT_PART_BYTES` (read by `encodeCase`) and a `graphs` stub;
// `getGraphAsync` is never called.
function fakeGraph(generateCase: GenerateCaseFn): GraphAppContext {
  return {
    config: {
      llm: { provider: "ollama", model: "test-model" },
      allowedLlms: undefined,
      LANGUAGES: ["en", "de"],
      MAX_CONTENT_PART_BYTES: 5_000_000,
    } as GraphAppContext["config"],
    runtime: {
      catalogs: {
        diagnosis: { toEnglish: (name: string) => name },
        anamnesis: { list: () => undefined },
      },
      llm: { structured: vi.fn(), text: vi.fn() },
    } as unknown as GraphAppContext["runtime"],
    ...planAndRenderFrom(generateCase),
    graphs: {
      plan: { getGraphAsync: async () => ({ nodes: {}, edges: [] }) },
      case: { getGraphAsync: async () => ({ nodes: {}, edges: [] }) },
    } as unknown as GraphAppContext["graphs"],
  } as GraphAppContext;
}

function abortError(): Error {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

/**
 * `generateCase` gated per jobId (from `getRequestContext()` ALS): each gate
 * opens via `release(jobId)`, `signal` abort rejects with `AbortError`, and
 * once released runs one `createTraceNode(bus)` node so labels flow, then
 * resolves a minimal case.
 */
function makeGatedGenerateCase(bus: EventBus) {
  const gates = new Map<
    string,
    { promise: Promise<void>; release: () => void }
  >();
  const signals = new Map<string, AbortSignal | undefined>();
  const traceNode = createTraceNode(bus);
  const doThing = traceNode(
    "some_node",
    async () => ({ ok: true }),
    "Doing a thing"
  );

  function gateFor(jobId: string) {
    let gate = gates.get(jobId);
    if (!gate) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => (release = resolve));
      gate = { promise, release };
      gates.set(jobId, gate);
    }
    return gate;
  }

  const generateCase = vi.fn(async () => {
    const ctx = getRequestContext();
    const jobId = ctx!.jobId!;
    const signal = ctx?.signal;
    signals.set(jobId, signal);
    const gate = gateFor(jobId);

    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const onAbort = () => reject(abortError());
      signal?.addEventListener("abort", onAbort);
      gate.promise.then(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });

    await doThing();
    // Full `Patient`: result is encoded through real `CaseWireSchema`/
    // `PatientSchema` here; other harnesses never encode.
    return {
      patient: {
        name: "Jane",
        age: 40,
        height: 165,
        weight: 60,
        gender: "female",
      },
    } as Case;
  }) as unknown as GenerateCaseFn;

  return {
    generateCase,
    release: (jobId: string) => gateFor(jobId).release(),
    signalWasAborted: (jobId: string) => signals.get(jobId)?.aborted === true,
  };
}

function createHarness(opts: { maxConcurrent?: number } = {}) {
  const bus = new EventBus();
  const channel: JobEventChannel = createJobEventChannel();
  wireLabels(bus, channel, new InMemoryLabelCatalog());
  const { generateCase, release, signalWasAborted } =
    makeGatedGenerateCase(bus);
  const graph = fakeGraph(generateCase);
  const service = createCaseGenerationService(graph, bus, channel, {
    ...(opts.maxConcurrent !== undefined && {
      maxConcurrent: opts.maxConcurrent,
    }),
  });
  return {
    bus,
    channel,
    graph,
    service,
    generateCase,
    release,
    signalWasAborted,
  };
}

async function startApp(
  graph: GraphAppContext,
  service: CaseGenerationService,
  jobEvents: JobEventChannel,
  directory?: JobDirectory
): Promise<{ server: Server; port: number }> {
  const app = createRestApp({
    graph,
    service,
    jobEvents,
    directory: directory ?? createLocalJobDirectory(jobEvents, service.cancel),
    features: new Set(["REST"]),
    readModel: createReadModel(graph, new Set(["REST"])),
    heartbeatMs: 40,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, port };
}

function requestBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    diagnosis: "Influenza",
    generationFlags: ["patient"],
    ...overrides,
  });
}

/**
 * Plan-mode request. English + `TRANSLATION_SANDWICH` unset in `fakeGraph`
 * means `translatesOutline` is false, so review outline equals
 * `planAndRenderFrom`'s: the five-section skeleton, `JSON.stringify(opts)` last.
 */
function planRequestBody(overrides: Record<string, unknown> = {}): string {
  return requestBody({ mode: "plan", language: "en", ...overrides });
}

/** Read from `reader` until `predicate(text)`; reject after `timeoutMs`. Copied from `labels.router.test.ts`. */
const buffers = new WeakMap<ReadableStreamDefaultReader<Uint8Array>, string>();

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 2000
): Promise<string> {
  const decoder = new TextDecoder();
  let text = buffers.get(reader) ?? "";
  const deadline = Date.now() + timeoutMs;

  while (!predicate(text)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      buffers.set(reader, text);
      throw new Error(
        `readUntil timed out after ${timeoutMs}ms; got: ${JSON.stringify(text)}`
      );
    }

    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("readUntil: read timed out")),
          remaining
        )
      ),
    ]);

    if (result.value) text += decoder.decode(result.value, { stream: true });
    buffers.set(reader, text);

    if (result.done) break;
  }

  if (!predicate(text)) {
    throw new Error(
      `stream ended before predicate matched; got: ${JSON.stringify(text)}`
    );
  }
  return text;
}

/** Parse the `data:` line of the first `event: <type>` frame in `text`. */
function extractEventData(text: string, type: string): unknown {
  const marker = `event: ${type}\ndata: `;
  const idx = text.indexOf(marker);
  if (idx === -1) {
    throw new Error(`event: ${type} not found in ${JSON.stringify(text)}`);
  }
  const start = idx + marker.length;
  const end = text.indexOf("\n", start);
  return JSON.parse(text.slice(start, end === -1 ? text.length : end));
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("POST /api/cases/generation — content negotiation, streaming, heartbeat", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it("accepted before any node event: event: accepted precedes event: label precedes event: result", async () => {
    const { channel, service, graph, release } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: requestBody({ jobId: "job-sse-1" }),
    });
    const reader = res.body!.getReader();

    const beforeRelease = await readUntil(reader, (t) =>
      t.includes("event: accepted")
    );
    expect(beforeRelease).toContain('"jobId":"job-sse-1"');
    expect(beforeRelease).not.toContain("event: label");

    release("job-sse-1");

    const afterResult = await readUntil(reader, (t) =>
      t.includes("event: result")
    );
    const idxAccepted = afterResult.indexOf("event: accepted");
    const idxLabel = afterResult.indexOf("event: label");
    const idxResult = afterResult.indexOf("event: result");
    expect(idxAccepted).toBeGreaterThanOrEqual(0);
    expect(idxLabel).toBeGreaterThan(idxAccepted);
    expect(idxResult).toBeGreaterThan(idxLabel);

    const data = extractEventData(afterResult, "result") as {
      jobId: string;
      language: string;
      patient: { name: string };
    };
    expect(data.jobId).toBe("job-sse-1");
    expect(data.language).toBeDefined();
    expect(data.patient.name).toBe("Jane");

    const { done } = await reader.read();
    expect(done).toBe(true);
  });

  it("server mints a jobId when omitted", async () => {
    const { channel, service, graph, release } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: requestBody(),
    });
    const reader = res.body!.getReader();

    const text = await readUntil(reader, (t) => t.includes("event: accepted"));
    const data = extractEventData(text, "accepted") as { jobId: string };
    expect(data.jobId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );

    release(data.jobId);
    await readUntil(reader, (t) => t.includes("event: result"));
  });

  it("heartbeat with no label activity: at least two ping frames, no label", async () => {
    const { channel, service, graph, release } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: requestBody({ jobId: "job-heartbeat" }),
    });
    const reader = res.body!.getReader();

    await readUntil(reader, (t) => t.includes("event: accepted"));
    await new Promise((resolve) => setTimeout(resolve, 200));

    const text = await readUntil(
      reader,
      (t) => (t.match(/: ping/g) ?? []).length >= 2,
      500
    );
    expect((text.match(/: ping/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(text).not.toContain("event: label");

    release("job-heartbeat");
    await readUntil(reader, (t) => t.includes("event: result"));
  });

  it("error frame: a thrown AppError becomes event: error", async () => {
    const bus = new EventBus();
    const channel = createJobEventChannel();
    wireLabels(bus, channel, new InMemoryLabelCatalog());
    const generateCase = vi.fn(async () => {
      throw new AppError("boom", "GENERATION_FAILED", 500);
    }) as unknown as GenerateCaseFn;
    const graph = fakeGraph(generateCase);
    const service = createCaseGenerationService(graph, bus, channel);
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: requestBody({ jobId: "job-error" }),
    });
    const reader = res.body!.getReader();

    const text = await readUntil(reader, (t) => t.includes("event: error"));
    const data = extractEventData(text, "error") as {
      error: { code: string };
    };
    expect(data.error.code).toBe("GENERATION_FAILED");

    const { done } = await reader.read();
    expect(done).toBe(true);
  });

  it("a result that fails to encode still ends the stream with event: error, not silently", async () => {
    const bus = new EventBus();
    const channel = createJobEventChannel();
    wireLabels(bus, channel, new InMemoryLabelCatalog());
    // Schema-invalid on wire (`PatientSchema` needs height/weight/gender):
    // encoding throws after headers sent, like a part over MAX_CONTENT_PART_BYTES.
    const generateCase = vi.fn(async () => ({
      patient: { name: "Jane" },
    })) as unknown as GenerateCaseFn;
    const graph = fakeGraph(generateCase);
    const service = createCaseGenerationService(graph, bus, channel);
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: requestBody({ jobId: "job-encode-fail" }),
    });
    const reader = res.body!.getReader();

    const text = await readUntil(reader, (t) => t.includes("event: error"));
    expect(text).not.toContain("event: result");
    const data = extractEventData(text, "error") as {
      error: { code: string };
    };
    expect(data.error.code).toBe("GENERATION_FAILED");
    const { done } = await reader.read();
    expect(done).toBe(true);
    consoleError.mockRestore();
  });

  it("duplicate jobId does not start a second generation — 409 on both Accept paths", async () => {
    const { channel, service, graph, release, generateCase } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const firstRes = await fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: requestBody({ jobId: "dup" }),
      }
    );
    const reader1 = firstRes.body!.getReader();
    await readUntil(reader1, (t) => t.includes("event: accepted"));

    const jsonRes = await fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: requestBody({ jobId: "dup" }),
      }
    );
    expect(jsonRes.status).toBe(409);
    const jsonBody = (await jsonRes.json()) as { error: { code: string } };
    expect(jsonBody.error.code).toBe("JOB_ALREADY_ACTIVE");

    const sseRes = await fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: requestBody({ jobId: "dup" }),
      }
    );
    expect(sseRes.status).toBe(409);
    const sseBody = (await sseRes.json()) as { error: { code: string } };
    expect(sseBody.error.code).toBe("JOB_ALREADY_ACTIVE");

    expect(generateCase).toHaveBeenCalledTimes(1);

    release("dup");
    await readUntil(reader1, (t) => t.includes("event: result"));
  });

  it("Accept: application/json keeps today's response shape", async () => {
    const { channel, service, graph, release } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const resultPromise = fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: requestBody({ jobId: "job-json-1" }),
      }
    );
    release("job-json-1");
    const res = await resultPromise;

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body = await res.json();
    const parsed = CaseGenerationResponseSchema.parse(body);
    expect(parsed).toHaveProperty("jobId");
    expect(parsed).toHaveProperty("language");
  });

  it("no Accept header returns the same JSON as Accept: application/json", async () => {
    const { channel, service, graph, release } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const resultPromise = fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: requestBody({ jobId: "job-json-2" }),
      }
    );
    release("job-json-2");
    const res = await resultPromise;

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
  });

  it("client disconnect still cancels — SSE path", async () => {
    const { channel, service, graph, generateCase, signalWasAborted } =
      createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;
    const completes: Record<string, unknown> = {};
    channel.subscribeAll((jobId, e) => {
      if (e.type === "complete") completes[jobId] = e.data;
    });

    const controller = new AbortController();
    const jobId = "job-disconnect-sse";
    const fetchPromise = fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: requestBody({ jobId }),
        signal: controller.signal,
      }
    );

    const res = await fetchPromise;
    const reader = res.body!.getReader();
    await readUntil(reader, (t) => t.includes("event: accepted"));

    controller.abort();
    await reader.cancel().catch(() => {});

    await waitUntil(() => channel.state(jobId) !== "active");
    expect(completes[jobId]).toMatchObject({ status: "cancelled" });
    expect(generateCase).toHaveBeenCalledTimes(1);
    expect(signalWasAborted(jobId)).toBe(true);
  });

  it("client disconnect still cancels — application/json path", async () => {
    const { channel, service, graph, generateCase, signalWasAborted } =
      createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;
    const completes: Record<string, unknown> = {};
    channel.subscribeAll((jobId, e) => {
      if (e.type === "complete") completes[jobId] = e.data;
    });

    const controller = new AbortController();
    const jobId = "job-disconnect-json";
    const fetchPromise = fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: requestBody({ jobId }),
        signal: controller.signal,
      }
    );
    fetchPromise.catch(() => {});

    await waitUntil(() => channel.state(jobId) === "active");
    controller.abort();

    await waitUntil(() => channel.state(jobId) !== "active");
    expect(completes[jobId]).toMatchObject({ status: "cancelled" });
    expect(generateCase).toHaveBeenCalledTimes(1);
    expect(signalWasAborted(jobId)).toBe(true);
  });

  it("?jobId= is gone — the query param no longer supplies the jobId", async () => {
    const { channel, service, graph, release } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(
      `http://127.0.0.1:${port}/api/cases/generation?jobId=abc`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: requestBody(),
      }
    );
    const reader = res.body!.getReader();

    const text = await readUntil(reader, (t) => t.includes("event: accepted"));
    const data = extractEventData(text, "accepted") as { jobId: string };
    expect(data.jobId).not.toBe("abc");

    release(data.jobId);
    await readUntil(reader, (t) => t.includes("event: result"));
  });

  it("invalid body jobId is a 400", async () => {
    const { channel, service, graph } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: requestBody({ jobId: "a.b" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_REQUEST_BODY");
  });

  it("queued behind MAX_CONCURRENT_GENERATIONS: accepted + heartbeat while queued, no label until the first finishes", async () => {
    const { channel, service, graph, release } = createHarness({
      maxConcurrent: 1,
    });
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const firstRes = await fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: requestBody({ jobId: "job-queue-1" }),
      }
    );
    const reader1 = firstRes.body!.getReader();
    await readUntil(reader1, (t) => t.includes("event: accepted"));

    const secondRes = await fetch(
      `http://127.0.0.1:${port}/api/cases/generation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: requestBody({ jobId: "job-queue-2" }),
      }
    );
    const reader2 = secondRes.body!.getReader();

    const acceptedText = await readUntil(reader2, (t) =>
      t.includes("event: accepted")
    );
    expect(acceptedText).toContain('"jobId":"job-queue-2"');

    const heartbeatText = await readUntil(
      reader2,
      (t) => (t.match(/: ping/g) ?? []).length >= 1
    );
    expect(heartbeatText).not.toContain("event: label");

    release("job-queue-1");
    release("job-queue-2");

    await readUntil(reader1, (t) => t.includes("event: result"));
    await readUntil(reader2, (t) => t.includes("event: result"));
  });
});

type Plan = { fixed: boolean; text: string }[];

describe("plan mode — a stateless call stops at its plan", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it("a plan-mode POST stops at 'planned' — 200 with the plan, JSON path", async () => {
    const { channel, service, graph } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: planRequestBody({ jobId: "job-plan-1" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      jobId: string;
      mode: string;
      language: string;
      plan: Plan;
    };
    expect(body.jobId).toBe("job-plan-1");
    expect(body.mode).toBe("plan");
    // planAndRenderFrom's outline: the five-section skeleton.
    expect(body.plan.filter((s) => s.fixed).map((s) => s.text)).toEqual([
      "## General",
      "## Patient",
      "## Chief complaint",
      "## Anamnesis",
      "## Procedures",
    ]);
  });

  it("SSE create in plan mode: event: accepted precedes event: plan, then the stream ends with no event: result", async () => {
    const { channel, service, graph } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: planRequestBody({ jobId: "job-plan-sse" }),
    });
    const reader = res.body!.getReader();

    const text = await readUntil(reader, (t) => t.includes("event: plan"));
    const idxAccepted = text.indexOf("event: accepted");
    const idxPlan = text.indexOf("event: plan");
    expect(idxAccepted).toBeGreaterThanOrEqual(0);
    expect(idxPlan).toBeGreaterThan(idxAccepted);

    const data = extractEventData(text, "plan") as {
      jobId: string;
      mode: string;
      plan: Plan;
    };
    expect(data.jobId).toBe("job-plan-sse");
    expect(data.mode).toBe("plan");

    const { done } = await reader.read();
    expect(done).toBe(true);
    expect(text).not.toContain("event: result");
  });

  it("normal mode SSE emits event: plan before event: result", async () => {
    const { channel, service, graph, release } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: requestBody({ jobId: "job-normal-plan" }),
    });
    const reader = res.body!.getReader();

    const beforeRelease = await readUntil(reader, (t) =>
      t.includes("event: plan")
    );
    expect(beforeRelease).not.toContain("event: result");

    release("job-normal-plan");

    const text = await readUntil(reader, (t) => t.includes("event: result"));
    const idxPlan = text.indexOf("event: plan");
    const idxResult = text.indexOf("event: result");
    expect(idxPlan).toBeGreaterThanOrEqual(0);
    expect(idxResult).toBeGreaterThan(idxPlan);

    const { done } = await reader.read();
    expect(done).toBe(true);
  });

  it("a malformed plan shape (not alternating editable/fixed) is a 400", async () => {
    const { channel, service, graph } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(
      `http://127.0.0.1:${port}/api/cases/generation/plan`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: requestBody({
          jobId: "job-plan-malformed",
          plan: [
            { fixed: true, text: "## General" },
            { fixed: true, text: "## Patient" },
          ],
        }),
      }
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_REQUEST_BODY");
  });

  it("the same jobId can be posted again after a 'planned' stop — no 409", async () => {
    const { channel, service, graph } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: planRequestBody({ jobId: "job-plan-reuse" }),
    });

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: planRequestBody({ jobId: "job-plan-reuse" }),
    });

    expect(res.status).not.toBe(409);
  });
});

describe("one route per action", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  const routes = [
    ["POST", "/api/cases/generation", "generate"],
    ["POST", "/api/cases/generation/plan", "acceptPlan"],
    ["PATCH", "/api/cases/generation/plan", "refinePlan"],
    ["PATCH", "/api/cases/generation", "refineField"],
  ] as const;

  const plan = [
    { fixed: false, text: "" },
    { fixed: true, text: "## General" },
    { fixed: false, text: "" },
  ];
  const bodies = {
    generate: {},
    acceptPlan: { plan },
    refinePlan: { plan, instruction: "x" },
    refineField: { regenerate: [{ path: ["chiefComplaint"] }] },
  };

  it.each(routes)(
    "%s %s reaches the service as '%s'",
    async (method, path, action) => {
      const { channel, graph } = createHarness();
      // Stub service: the route's only job is to name the action.
      const start = vi.fn(() => ({
        accepted: true as const,
        jobId: "job-r",
        result: Promise.resolve({
          jobId: "job-r",
          status: "failed" as const,
          error: new AppError("stub", "TEAPOT", 418),
        }),
      }));
      const service = {
        start,
        cancel: vi.fn(),
      } as unknown as CaseGenerationService;
      ({ server } = await startApp(graph, service, channel));
      const port = (server.address() as AddressInfo).port;

      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diagnosis: "Influenza",
          ...bodies[action],
        }),
      });

      expect(res.status).toBe(418);
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0]![0]).toMatchObject({ action });
    }
  );

  it("a body of another action is a 400 on this route", async () => {
    const { channel, service, graph } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/generation`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: requestBody(),
    });

    expect(res.status).toBe(400);
  });

  it("POST /api/cases is gone: 404", async () => {
    const { channel, service, graph } = createHarness();
    ({ server } = await startApp(graph, service, channel));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: requestBody(),
    });

    expect(res.status).toBe(404);
  });
});

/** `JobDirectory` with scripted `cancel`; `watch` unused. */
function stubDirectory(cancel: JobDirectory["cancel"]): JobDirectory {
  return {
    watch: () => Promise.reject(new Error("not used by these tests")),
    cancel,
  };
}

describe("DELETE /api/cases/:jobId — via the JobDirectory port", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('directory.cancel() → "cancelled" is a 204', async () => {
    const { channel, service, graph } = createHarness();
    const directory = stubDirectory(async () => "cancelled");
    ({ server } = await startApp(graph, service, channel, directory));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/job-x`, {
      method: "DELETE",
    });
    expect(res.status).toBe(204);
  });

  it('directory.cancel() → "finished" is a 404 mentioning "already finished"', async () => {
    const { channel, service, graph } = createHarness();
    const directory = stubDirectory(async () => "finished");
    ({ server } = await startApp(graph, service, channel, directory));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/job-x`, {
      method: "DELETE",
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("already finished");
  });

  it('directory.cancel() → "unknown" is a 404', async () => {
    const { channel, service, graph } = createHarness();
    const directory = stubDirectory(async () => "unknown");
    ({ server } = await startApp(graph, service, channel, directory));
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/job-x`, {
      method: "DELETE",
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("directory.cancel() rejecting (backbone timeout) is a 504", async () => {
    const { channel, service, graph } = createHarness();
    const directory = stubDirectory(async () => {
      throw new Error("no reply in time");
    });
    ({ server } = await startApp(graph, service, channel, directory));
    const port = (server.address() as AddressInfo).port;
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const res = await fetch(`http://127.0.0.1:${port}/api/cases/job-x`, {
      method: "DELETE",
    });
    expect(res.status).toBe(504);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UPSTREAM_TIMEOUT");
    consoleError.mockRestore();
  });
});
