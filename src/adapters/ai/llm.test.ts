import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
} from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ModelUnreachableError } from "@/core/graph/errors/AppError.js";
import type { Config } from "@/core/graph/config.js";
import { chatModelLlmPort, createLlmPort } from "./llm.js";
import { RepetitionLoopError } from "./loopWatchdog.js";

function fakePort(invoke: ReturnType<typeof vi.fn>) {
  const withStructuredOutput = vi.fn().mockReturnValue({ invoke });
  const model = { withStructuredOutput, invoke } as unknown as BaseChatModel;
  const modelFor = vi.fn().mockReturnValue(model);
  return { port: chatModelLlmPort(modelFor), modelFor, withStructuredOutput };
}

const call = { role: "judge", temperature: "deterministic" } as const;
const prompt = { system: "sys", user: "usr" };

describe("chatModelLlmPort", () => {
  it("structured: passes messages in order, schema, signal and llmConfig", async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true });
    const { port, modelFor, withStructuredOutput } = fakePort(invoke);
    const schema = z.object({ ok: z.boolean() });
    const controller = new AbortController();
    const signal = controller.signal;
    const llmConfig = { provider: "ollama", model: "m" } as const;

    const result = await port.structured(call, prompt, schema, {
      llmConfig,
      signal,
    });

    expect(result).toEqual({ ok: true });
    expect(modelFor).toHaveBeenCalledWith(call, llmConfig);
    expect(withStructuredOutput).toHaveBeenCalledWith({
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    });
    const [messages, options] = invoke.mock.calls[0]!;
    expect(messages[0]).toBeInstanceOf(SystemMessage);
    expect(messages[0].content).toBe("sys");
    expect(messages[1]).toBeInstanceOf(HumanMessage);
    expect(messages[1].content).toBe("usr");
    // the request's signal still aborts the call (combined with the watchdog's)
    expect(options.signal.aborted).toBe(false);
    controller.abort();
    expect(options.signal.aborted).toBe(true);
  });

  it("structured: a looping stream is aborted and surfaces as RepetitionLoopError", async () => {
    let tokens = 0;
    const invoke = vi.fn(
      (
        _messages,
        options: {
          signal: AbortSignal;
          callbacks: { handleLLMNewToken(t: string): void }[];
        }
      ) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () =>
            reject(new Error("Aborted"))
          );
          const feed = () => {
            if (options.signal.aborted || tokens > 10_000) return;
            tokens++;
            options.callbacks[0]!.handleLLMNewToken(
              '{"name":"fever and chills"},'
            );
            setImmediate(feed);
          };
          feed();
        })
    );
    const { port } = fakePort(invoke);

    await expect(
      port.structured(call, prompt, z.object({ symptoms: z.array(z.string()) }))
    ).rejects.toBeInstanceOf(RepetitionLoopError);
    expect(tokens).toBeLessThan(10);
  });

  it("structured: allowBoundedRepeats lets repeated items finish on a maxItems-bounded schema", async () => {
    const repeated = Array.from(
      { length: 20 },
      () => "Serum chemistry > Sodium"
    );
    const stream = JSON.stringify({ reasoning: null, procedures: repeated });
    const invoke = vi.fn(
      async (
        _messages,
        options: {
          signal: AbortSignal;
          callbacks: { handleLLMNewToken(t: string): void }[];
        }
      ) => {
        for (let i = 0; i < stream.length; i += 8) {
          if (options.signal.aborted) throw new Error("Aborted");
          options.callbacks[0]!.handleLLMNewToken(stream.slice(i, i + 8));
        }
        return { reasoning: null, procedures: repeated };
      }
    );
    const boundedSchema = z.object({
      reasoning: z.string().nullable(),
      procedures: z.array(z.string()).min(1).max(20),
    });

    const { port: allowedPort } = fakePort(invoke);
    await expect(
      allowedPort.structured(
        { ...call, allowBoundedRepeats: true },
        prompt,
        boundedSchema
      )
    ).resolves.toEqual({ reasoning: null, procedures: repeated });

    const { port: strictPort } = fakePort(invoke);
    await expect(
      strictPort.structured(call, prompt, boundedSchema)
    ).rejects.toBeInstanceOf(RepetitionLoopError);
  });

  it("structured: allowBoundedRepeats still aborts single-string loops and unbounded arrays", async () => {
    const streamTokens = (tokens: string[]) =>
      vi.fn(
        async (
          _messages,
          options: {
            signal: AbortSignal;
            callbacks: { handleLLMNewToken(t: string): void }[];
          }
        ) => {
          for (const t of tokens) {
            if (options.signal.aborted) throw new Error("Aborted");
            options.callbacks[0]!.handleLLMNewToken(t);
          }
          return { reasoning: "ok", procedures: ["a"] };
        }
      );

    // Loop inside `reasoning` on a bounded schema is still caught.
    const { port: reasoningPort } = fakePort(
      streamTokens([
        '{"reasoning":"',
        ...Array.from(
          { length: 10 },
          () => "The patient has persistent fever and chills. "
        ),
      ])
    );
    await expect(
      reasoningPort.structured(
        { ...call, allowBoundedRepeats: true },
        prompt,
        z.object({
          reasoning: z.string().nullable(),
          procedures: z.array(z.string()).min(1).max(20),
        })
      )
    ).rejects.toBeInstanceOf(RepetitionLoopError);

    // Any unbounded array in the schema disables allowBoundedRepeats.
    const { port: unboundedPort } = fakePort(
      streamTokens([
        '{"reasoning":null,"procedures":[',
        ...Array.from({ length: 10 }, () => '"Serum chemistry > Sodium",'),
      ])
    );
    await expect(
      unboundedPort.structured(
        { ...call, allowBoundedRepeats: true },
        prompt,
        z.object({
          reasoning: z.string().nullable(),
          procedures: z.array(z.string()).min(1),
        })
      )
    ).rejects.toBeInstanceOf(RepetitionLoopError);
  });

  it("structured: throws on a non-object root before calling the model", async () => {
    const invoke = vi.fn();
    const { port } = fakePort(invoke);
    const schema = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("a") }),
    ]);
    await expect(
      port.structured(call, prompt, schema as unknown as z.ZodObject)
    ).rejects.toThrow(/root must be an object/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("structured: maps a fetch failure to ModelUnreachableError", async () => {
    const { port } = fakePort(
      vi.fn().mockRejectedValue(new Error("fetch failed"))
    );
    await expect(
      port.structured(call, prompt, z.object({}))
    ).rejects.toBeInstanceOf(ModelUnreachableError);
  });

  it("text: asks for outputFormat text and returns the message text", async () => {
    const invoke = vi.fn().mockResolvedValue(new AIMessage("hello"));
    const { port, modelFor, withStructuredOutput } = fakePort(invoke);

    const result = await port.text(call, prompt, {
      llmConfig: { model: "m" },
    });

    expect(result).toBe("hello");
    expect(modelFor).toHaveBeenCalledWith(call, {
      model: "m",
      outputFormat: "text",
    });
    expect(withStructuredOutput).not.toHaveBeenCalled();
    expect(invoke.mock.calls[0]![1]).toBeUndefined();
  });
});

describe("createLlmPort", () => {
  it("never logs the API key", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const port = createLlmPort({} as Config);
    await port
      .text(call, prompt, {
        llmConfig: {
          provider: "openai",
          model: "m",
          apiKey: "sk-secret",
          url: "http://127.0.0.1:1",
        },
        signal: AbortSignal.abort(),
      })
      .catch(() => {});
    expect(debug).toHaveBeenCalled();
    expect(JSON.stringify(debug.mock.calls)).not.toContain("sk-secret");
    debug.mockRestore();
  });

  it.each([
    {
      provider: "openai" as const,
      sent: (body: Record<string, unknown>) => body.response_format,
      expected: {
        type: "json_schema",
        json_schema: {
          strict: true,
          schema: {
            additionalProperties: false,
            properties: { k: { const: "a" } },
          },
        },
      },
    },
    {
      provider: "google" as const,
      sent: (body: Record<string, unknown>) => body.generationConfig,
      // Gemini has no `const`: the google delta turns it into an enum
      expected: {
        responseJsonSchema: {
          required: ["ok", "k"],
          properties: { k: { enum: ["a"] } },
        },
      },
    },
  ])(
    "$provider: asks for native strict structured output with the portable schema",
    async ({ provider, sent, expected }) => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      const bodies: Record<string, unknown>[] = [];
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
          // OpenAI passes (url, init); @langchain/google a Request.
          const body = init?.body ?? (await (input as Request).clone().text());
          bodies.push(JSON.parse(String(body)));
          return new Response('{"error":{"message":"stub"}}', { status: 400 });
        });

      await createLlmPort({} as Config)
        .structured(
          call,
          prompt,
          z.object({ ok: z.boolean(), k: z.literal("a") }),
          {
            llmConfig: { provider, model: "m", apiKey: "k" },
          }
        )
        .catch(() => {});

      expect(sent(bodies[0]!)).toMatchObject(expected);
      fetch.mockRestore();
      vi.mocked(console.debug).mockRestore();
    }
  );

  it.each([
    {
      provider: "ollama" as const,
      line: (t: string) =>
        JSON.stringify({
          model: "m",
          created_at: "",
          message: { role: "assistant", content: t },
          done: false,
        }) + "\n",
    },
    {
      provider: "openai" as const,
      line: (t: string) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })}\n\n`,
    },
    {
      provider: "google" as const,
      line: (t: string) =>
        `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: t }] }, index: 0 }] })}\n\n`,
    },
  ])(
    "$provider: a looping stream is cut off by the watchdog",
    async ({ provider, line }) => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      let served = 0;
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                // ends on its own so a missed abort fails, not hangs
                if (served++ > 2000) return controller.close();
                controller.enqueue(
                  new TextEncoder().encode(
                    line(served === 1 ? '{"symptoms":[' : '"fever and chills",')
                  )
                );
              },
            }),
            {
              headers: {
                "content-type":
                  provider === "ollama"
                    ? "application/x-ndjson"
                    : "text/event-stream",
              },
            }
          )
      );

      await expect(
        createLlmPort({} as Config).structured(
          call,
          prompt,
          z.object({ symptoms: z.array(z.string()) }),
          {
            llmConfig: {
              provider,
              model: "m",
              apiKey: "k",
              url: "http://llm.test",
            },
          }
        )
      ).rejects.toBeInstanceOf(RepetitionLoopError);
      expect(served).toBeLessThan(100);
      fetch.mockRestore();
      vi.mocked(console.debug).mockRestore();
    }
  );

  it("ollama: the structured call's schema overrides the constructor's format json", async () => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const formats: unknown[] = [];
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        formats.push(JSON.parse(String(init?.body)).format);
        return new Response(
          JSON.stringify({
            model: "m",
            created_at: new Date().toISOString(),
            message: { role: "assistant", content: '{"ok":true}' },
            done: true,
          }) + "\n"
        );
      });
    const port = createLlmPort({} as Config);
    const llmConfig = {
      provider: "ollama",
      model: "m",
      url: "http://ollama.test",
    } as const;

    await port.structured(call, prompt, z.object({ ok: z.boolean() }), {
      llmConfig,
    });
    await port.text(call, prompt, { llmConfig });

    expect(formats[0]).toMatchObject({
      properties: { ok: { type: "boolean" } },
    });
    expect(formats[1]).toBeUndefined();
    fetch.mockRestore();
    vi.mocked(console.debug).mockRestore();
  });
});
