import { describe, expect, it, vi } from "vitest";
import { assertPlanRenderable, checkPlan, renderPlan } from "./pipeline.js";
import {
  defineModalityProvider,
  type ModalityPlan,
  type ModalityProvider,
} from "./ports.js";
import z from "zod";
import { createLogger } from "@/core/graph/utils/logger.js";
import { EventBus } from "@/core/event-bus.js";

function noopLogger() {
  return createLogger(new EventBus());
}

function makeCountingTextProvider(): {
  provider: ModalityProvider<unknown>;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  const provider: ModalityProvider<unknown> = {
    id: "text",
    mime: "text/plain",
    description: "test text provider",
    inputSchema: z.unknown(),
    render: async (batch) => {
      calls.push(batch);
      return (batch as { alt: string }[]).map((b) =>
        new TextEncoder().encode(b.alt)
      );
    },
  };
  return { provider, calls };
}

describe("renderPlan — batching", () => {
  it("makes exactly ONE render call per provider, carrying every unit's requests for that provider", async () => {
    const { provider, calls } = makeCountingTextProvider();
    const plan: ModalityPlan = {
      "Current Symptoms": [
        { provider: "text", input: { instruction: "fever" }, alt: "Fever." },
      ],
      "Past Illnesses": [
        { provider: "text", input: { instruction: "none" }, alt: "None." },
      ],
    };

    const result = await renderPlan([provider], plan, undefined, noopLogger());

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      { input: { instruction: "fever" }, alt: "Fever." },
      { input: { instruction: "none" }, alt: "None." },
    ]);
    expect(
      new TextDecoder().decode(result["Current Symptoms"]![0]!.value)
    ).toBe("Fever.");
    expect(new TextDecoder().decode(result["Past Illnesses"]![0]!.value)).toBe(
      "None."
    );
    expect(result["Current Symptoms"]![0]!.alt).toBe("Fever.");
  });
});

describe("renderPlan — empty input", () => {
  it("passes {} to a provider whose input the planner grammar left out", async () => {
    const provider = defineModalityProvider({
      id: "text",
      mime: "text/plain",
      description: "empty-input text provider",
      inputSchema: z.object({}),
      render: async (batch) =>
        batch.map((b) => new TextEncoder().encode(b.alt)),
    });
    const plan: ModalityPlan = { cc: [{ provider: "text", alt: "Fever." }] };

    const parts = await renderPlan([provider], plan, undefined, noopLogger());

    expect(parts.cc![0]!.alt).toBe("Fever.");
  });
});

describe("renderPlan — planned order, not completion order", () => {
  it("scatters results back in PLANNED order — the first-planned request resolves last", async () => {
    const slow: ModalityProvider<unknown> = {
      id: "slow",
      mime: "application/x-slow",
      description: "slow",
      inputSchema: z.unknown(),
      render: async (batch) => {
        await new Promise((r) => setTimeout(r, 30));
        return (batch as { input: string }[]).map((v) =>
          new TextEncoder().encode(`slow:${v.input}`)
        );
      },
    };
    const fast: ModalityProvider<unknown> = {
      id: "fast",
      mime: "application/x-fast",
      description: "fast",
      inputSchema: z.unknown(),
      render: async (batch) =>
        (batch as { input: string }[]).map((v) =>
          new TextEncoder().encode(`fast:${v.input}`)
        ),
    };

    const plan: ModalityPlan = {
      unit: [
        { provider: "slow", input: "a", alt: "slow alt" },
        { provider: "fast", input: "b", alt: "fast alt" },
      ],
    };

    const result = await renderPlan(
      [slow, fast],
      plan,
      undefined,
      noopLogger()
    );

    expect(result.unit!.map((p) => p.type)).toEqual([
      "application/x-slow",
      "application/x-fast",
    ]);
    expect(new TextDecoder().decode(result.unit![0]!.value)).toBe("slow:a");
    expect(new TextDecoder().decode(result.unit![1]!.value)).toBe("fast:b");
  });
});

describe("renderPlan — failure policy", () => {
  it("logs and drops a throwing provider's parts, without failing units another provider still served", async () => {
    const throwing: ModalityProvider<unknown> = {
      id: "broken",
      mime: "application/x-broken",
      description: "always throws",
      inputSchema: z.unknown(),
      render: async () => {
        throw new Error("boom");
      },
    };
    const ok: ModalityProvider<unknown> = {
      id: "ok",
      mime: "text/plain",
      description: "ok",
      inputSchema: z.unknown(),
      render: async (batch) =>
        (batch as string[]).map((v) => new TextEncoder().encode(v)),
    };

    const plan: ModalityPlan = {
      mixed: [
        { provider: "broken", input: "x", alt: "broken alt" },
        { provider: "ok", input: "kept", alt: "kept alt" },
      ],
    };

    const result = await renderPlan(
      [throwing, ok],
      plan,
      undefined,
      noopLogger()
    );

    expect(result.mixed).toHaveLength(1);
    expect(result.mixed![0]!.alt).toBe("kept alt");
  });

  it("drops parts for a provider id the plan names but the registry does not carry", async () => {
    const plan: ModalityPlan = {
      unit: [{ provider: "missing", input: "x", alt: "x" }],
    };

    await expect(renderPlan([], plan, undefined, noopLogger())).rejects.toThrow(
      /zero parts/i
    );
  });

  it("throws when a unit is left with zero parts after every provider for it failed", async () => {
    const throwing: ModalityProvider<unknown> = {
      id: "broken",
      mime: "application/x-broken",
      description: "always throws",
      inputSchema: z.unknown(),
      render: async () => {
        throw new Error("boom");
      },
    };
    const plan: ModalityPlan = {
      unit: [{ provider: "broken", input: "x", alt: "x" }],
    };

    await expect(
      renderPlan([throwing], plan, undefined, noopLogger())
    ).rejects.toThrow(/zero parts/i);
  });
});

const broken = (id = "img"): ModalityProvider<unknown> => ({
  id,
  mime: "image/png",
  description: "always throws",
  inputSchema: z.unknown(),
  render: async () => {
    throw new Error("boom");
  },
});

describe("renderPlan — text fallback", () => {
  it("re-renders a failed provider's parts via text, at their planned index, in one batch", async () => {
    const { provider, calls } = makeCountingTextProvider();
    const plan: ModalityPlan = {
      a: [
        { provider: "text", alt: "first" },
        { provider: "img", input: {}, alt: "img a" },
      ],
      b: [{ provider: "img", input: {}, alt: "img b" }],
    };
    const warn = vi.fn();
    const log = { info() {}, warn, error() {} };

    const result = await renderPlan([provider, broken()], plan, undefined, log);

    expect(result.a!.map((p) => [p.type, p.alt])).toEqual([
      ["text/plain", "first"],
      ["text/plain", "img a"],
    ]);
    expect(result.b![0]!.alt).toBe("img b");
    expect(calls).toHaveLength(2); // text's own batch, one fallback batch
    expect(calls[1]).toEqual([
      { input: {}, alt: "img a" },
      { input: {}, alt: "img b" },
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('provider "img" failed (boom); 2 part(s)')
    );
  });

  it("falls back for an unregistered provider id too", async () => {
    const { provider } = makeCountingTextProvider();
    const result = await renderPlan(
      [provider],
      { u: [{ provider: "nope", input: {}, alt: "x" }] },
      undefined,
      noopLogger()
    );
    expect(result.u![0]!.type).toBe("text/plain");
  });

  it("still throws zero parts when text itself fails, and does not retry it through text", async () => {
    let calls = 0;
    const text = broken("text");
    const counting = {
      ...text,
      render: async () => {
        calls++;
        throw new Error("boom");
      },
    };
    await expect(
      renderPlan(
        [counting],
        { u: [{ provider: "text", alt: "x" }] },
        undefined,
        noopLogger()
      )
    ).rejects.toThrow(/zero parts/i);
    expect(calls).toBe(1);
  });
});

function validating(
  reasons: (string | null)[] | Error
): ModalityProvider<unknown> {
  return defineModalityProvider({
    id: "img",
    mime: "image/png",
    description: "validating",
    inputSchema: z.unknown(),
    render: async () => [],
    validate: async () => {
      if (reasons instanceof Error) throw reasons;
      return reasons;
    },
  });
}

describe("checkPlan / assertPlanRenderable", () => {
  const plan: ModalityPlan = {
    u: [
      { provider: "text", alt: "t" },
      { provider: "img", input: {}, alt: "i" },
    ],
  };

  it("lists unit, part, provider and reason; ignores providers without validate", async () => {
    const { provider } = makeCountingTextProvider();
    const msg = await checkPlan(
      [provider, validating(["no such record"])],
      plan,
      undefined,
      noopLogger()
    );
    expect(msg).toContain('- unit "u", part 2 (img): no such record');
    expect(msg).not.toContain("(text)");
    expect(
      await checkPlan([validating([null])], plan, undefined, noopLogger())
    ).toBeNull();
  });

  it("trusts the plan and warns when validate throws", async () => {
    const warn = vi.fn();
    const msg = await checkPlan(
      [validating(new Error("down"))],
      plan,
      undefined,
      { info() {}, warn, error() {} }
    );
    expect(msg).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("rethrows a validate error when the request was cancelled", async () => {
    const warn = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(
      checkPlan(
        [validating(new Error("aborted"))],
        plan,
        { signal: controller.signal },
        { info() {}, warn, error() {} }
      )
    ).rejects.toThrow("aborted");
    expect(warn).not.toHaveBeenCalled();
  });

  it("throws unless it is the last attempt, then warns and resolves", async () => {
    const providers = [validating(["bad"])];
    await expect(
      assertPlanRenderable(providers, plan, undefined, noopLogger(), false)
    ).rejects.toThrow(/part 2 \(img\): bad/);
    const warn = vi.fn();
    await assertPlanRenderable(
      providers,
      plan,
      undefined,
      { info() {}, warn, error() {} },
      true
    );
    expect(warn).toHaveBeenCalledOnce();
  });
});
