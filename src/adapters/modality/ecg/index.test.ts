import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { ECG_PROTO } from "./grpc.js";
import type { EcgClient } from "./grpc.js";
import { ecgModule, ecgProvider } from "./index.js";

const PNG = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");
const requests: unknown[] = [];
let server: grpc.Server;
let env: { ECG_GRPC_ADDRESS: string };

// A fake AetioECG over the real contract: proves the wire mapping, not just the provider.
beforeAll(async () => {
  const pkg = grpc.loadPackageDefinition(
    protoLoader.loadSync(ECG_PROTO, { enums: String, defaults: true })
  ) as unknown as {
    aetioecg: { v1: { EcgService: { service: grpc.ServiceDefinition } } };
  };
  server = new grpc.Server();
  server.addService(pkg.aetioecg.v1.EcgService.service, {
    ListOptions: (_call: unknown, cb: grpc.sendUnaryData<unknown>) =>
      cb(null, {
        source: "fake",
        statements: [
          { code: "AFIB", description: "atrial fibrillation" },
          { code: "STACH", description: "sinus tachycardia" },
        ],
      }),
    CheckEcg: (
      call: grpc.ServerUnaryCall<{ statements: string[] }, unknown>,
      cb: grpc.sendUnaryData<unknown>
    ) =>
      cb(
        null,
        call.request.statements.length > 1
          ? { available: false, reason: "try fewer statements" }
          : { available: true, reason: "" }
      ),
    GetEcg: (
      call: grpc.ServerUnaryCall<unknown, unknown>,
      cb: grpc.sendUnaryData<unknown>
    ) => {
      requests.push(call.request);
      cb(null, { mimeType: "image/png", image: PNG });
    },
  });
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (error, p) => (error ? reject(error) : resolve(p))
    )
  );
  env = { ECG_GRPC_ADDRESS: `127.0.0.1:${port}` };
});

afterAll(() => server.forceShutdown());

describe("ecgModule", () => {
  it("probes the codes into the grammar and renders a PNG over gRPC", async () => {
    const options = await ecgModule.probe!(env);
    const provider = ecgModule.create(env, {} as never, "ECG.", options);

    expect(provider.description).toContain("AFIB (atrial fibrillation)");
    expect(
      provider.inputSchema.safeParse({
        statements: ["STEMI"],
        sex: null,
        age: null,
        heartRate: null,
      }).success
    ).toBe(false);

    const [png] = await provider.render(
      [
        {
          input: {
            statements: ["AFIB"],
            sex: "female",
            age: 67,
            heartRate: 120,
          },
          alt: "AF",
        },
      ],
      {}
    );
    expect(Buffer.from(png!)).toEqual(PNG);
    expect(requests[0]).toMatchObject({
      statements: ["AFIB"],
      sex: "SEX_FEMALE",
      age: 67,
      heartRate: 120,
      format: "IMAGE_FORMAT_PNG",
    });
  });

  it("validates over the real contract: null when servable, else the reason", async () => {
    const options = await ecgModule.probe!(env);
    const provider = ecgModule.create(env, {} as never, "ECG.", options);
    const one = { statements: ["AFIB"], sex: null, age: null, heartRate: null };
    const two = {
      statements: ["AFIB", "STACH"],
      sex: null,
      age: null,
      heartRate: null,
    };
    expect(
      await provider.validate!(
        [
          { input: one, alt: "AF" },
          { input: two, alt: "fast AF" },
        ],
        {}
      )
    ).toEqual([null, "try fewer statements"]);
  });

  it("drops trailing statements no PTB-XL record shows together", async () => {
    const asked: string[][] = [];
    const client = {
      getEcg: async ({ statements }: { statements: string[] }) => {
        asked.push(statements);
        if (statements.length > 1)
          throw Object.assign(new Error("no record"), {
            code: grpc.status.INVALID_ARGUMENT,
          });
        return new Uint8Array([1]);
      },
    } as unknown as EcgClient;
    const provider = ecgProvider(
      client,
      {
        source: "fake",
        statements: ["AFIB", "STACH"].map((code) => ({
          code,
          description: "",
        })),
      },
      "ECG."
    );
    const input = {
      statements: ["AFIB", "STACH"],
      sex: null,
      age: null,
      heartRate: null,
    };
    await provider.render([{ input, alt: "AF" }], {});
    expect(asked).toEqual([["AFIB", "STACH"], ["AFIB"]]);
  });
});
