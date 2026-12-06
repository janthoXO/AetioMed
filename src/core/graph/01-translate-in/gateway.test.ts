// `userInstructions` translated to English alongside `diagnosis`.
import { chatModelLlmPort } from "@/adapters/ai/llm.js";
import { describe, expect, it } from "vitest";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { translateUserInstructionsToEnglish } from "./gateway.js";
import type { GraphRuntime } from "@/core/graph/runtime.js";

function fakeRuntime(responseJson: string): GraphRuntime {
  return {
    llm: chatModelLlmPort(
      () => new FakeListChatModel({ responses: [responseJson] })
    ),
    log: { info() {}, warn() {}, error() {} },
    clock: () => new Date("2024-01-01T00:00:00.000Z"),
  } as unknown as GraphRuntime;
}

describe("translateUserInstructionsToEnglish", () => {
  it("translates the instructions string", async () => {
    const runtime = fakeRuntime(
      JSON.stringify({ instructions: "Keep it simple." })
    );

    const result = await translateUserInstructionsToEnglish(runtime, {
      userInstructions: "Halte es einfach.",
      language: "de",
    });

    expect(result).toBe("Keep it simple.");
  });
});
