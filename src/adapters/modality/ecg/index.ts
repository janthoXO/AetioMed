import z from "zod";
import { status as grpcStatus } from "@grpc/grpc-js";
import {
  defineModalityProvider,
  type ModalityProvider,
} from "@/core/graph/shared/modality/ports.js";
import { retry } from "@/core/graph/shared/prompt/retry.js";
import type { ModalityProviderModule } from "../resolve.js";
import {
  createGrpcEcgClient,
  type EcgClient,
  type EcgOptions,
  type EcgRequest,
} from "./grpc.js";

const EnvSchema = z.object({
  /** AetioECG's gRPC server, `host:port`, e.g. localhost:50051. */
  ECG_GRPC_ADDRESS: z.string().min(1),
});

/**
 * Real 12-lead ECGs (PTB-XL) for the SCP-ECG statements the planner picks.
 * The codes come from `ListOptions` at startup, so the grammar only admits
 * what the server can serve. The PNG holds no text to translate.
 */
export function ecgProvider(
  client: EcgClient,
  options: EcgOptions,
  description: string
): ModalityProvider<unknown> {
  const codes = options.statements.map((s) => s.code);
  return defineModalityProvider({
    id: "ecg",
    mime: "image/png",
    description: `${description} Statement codes: ${options.statements
      .map((s) => `${s.code} (${s.description})`)
      .join(", ")}.`,
    inputSchema: z.object({
      statements: z
        .array(z.enum(codes))
        .min(1)
        // A real 12-lead report carries a handful of statements, and an
        // unbounded enum array is where a looping model never stops.
        .max(5)
        .describe(
          'SCP-ECG statement codes the ECG must show, e.g. ["AFIB"] or ["IMI", "SR"]; ["NORM"] for a normal ECG'
        ),
      sex: z
        .enum(["male", "female"])
        .nullable()
        .describe("The patient's sex; null if unknown"),
      age: z
        .number()
        .int()
        .min(0)
        .max(120)
        .nullable()
        .describe("The patient's age in years; null if unknown"),
      heartRate: z
        .number()
        .int()
        .min(20)
        .max(250)
        .nullable()
        .describe(
          "Ventricular rate in beats per minute: the rate this part's alt states; null only if the alt states none"
        ),
    }),
    // A server without CheckEcg throws UNIMPLEMENTED: "cannot tell", plan trusted.
    validate: (batch, context) =>
      Promise.all(
        batch.map(({ input }) =>
          client.checkEcg(input as EcgRequest, context.signal)
        )
      ),
    render: (batch, context) =>
      Promise.all(
        batch.map(({ input }) =>
          getEcgDropping(client, input as EcgRequest, context.signal)
        )
      ),
  });
}

/**
 * The net under `validate` (which plans around this up front, when the server
 * has CheckEcg). PTB-XL may hold no record with every statement (e.g. AFIB + STACH, a
 * contradiction the planner still picks for a fast AF): AetioECG answers
 * INVALID_ARGUMENT, so drop statements from the end until one matches — the
 * first is the planner's lead finding. Any other error is rethrown.
 */
async function getEcgDropping(
  client: EcgClient,
  input: EcgRequest,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  for (let n = input.statements.length; ; n--) {
    try {
      return await client.getEcg(
        { ...input, statements: input.statements.slice(0, n) },
        signal
      );
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (n === 1 || code !== grpcStatus.INVALID_ARGUMENT) throw error;
    }
  }
}

/** 12-lead ECG images for procedure results, served by AetioECG over gRPC. */
export const ecgModule: ModalityProviderModule<typeof EnvSchema, EcgOptions> = {
  id: "ecg",
  fields: {
    procedureResult: {
      mode: "optional",
      description:
        "A real recorded 12-lead ECG as an image, showing the SCP-ECG statements in its input. Only for an ECG procedure; its alt states the ECG findings (rhythm, rate, axis, intervals, ST/T changes) matching those statements, and its input's heartRate is the rate the alt states.",
    },
  },
  env: EnvSchema,
  probe: async (env) => {
    const client = createGrpcEcgClient(env.ECG_GRPC_ADDRESS);
    try {
      return await retry(() => client.listOptions(), 2, 1000);
    } finally {
      client.close();
    }
  },
  create: (env, _runtime, description, options) =>
    ecgProvider(
      createGrpcEcgClient(env.ECG_GRPC_ADDRESS),
      options,
      description
    ),
};
