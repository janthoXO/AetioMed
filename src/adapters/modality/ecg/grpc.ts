import z from "zod";
import { contractPath, createGrpcService } from "../grpc.js";

/** Copy of AetioECG's contract (its `proto/aetioecg/v1/ecg.proto` is the source of truth). */
export const ECG_PROTO = contractPath("aetioecg/v1/ecg.proto");

/** `GetEcg` reads the record from PTB-XL, possibly from PhysioNet on demand. */
const DEADLINE_MS = 60_000;

const EcgOptionsSchema = z.object({
  source: z.string(),
  statements: z
    .array(z.object({ code: z.string().min(1), description: z.string() }))
    .min(1),
});
export type EcgOptions = z.infer<typeof EcgOptionsSchema>;

const EcgSchema = z.object({
  mimeType: z.literal("image/png"),
  image: z.instanceof(Uint8Array),
});

const EcgCheckSchema = z.object({ available: z.boolean(), reason: z.string() });

export type EcgRequest = {
  statements: string[];
  sex: "male" | "female" | null;
  age: number | null;
  /** Ventricular rate in bpm; AetioECG picks the closest record. */
  heartRate: number | null;
};

export interface EcgClient {
  listOptions(): Promise<EcgOptions>;
  /** One 12-lead ECG as PNG bytes. */
  getEcg(
    request: EcgRequest,
    signal?: AbortSignal
  ): Promise<Uint8Array<ArrayBuffer>>;
  /** null when GetEcg would serve the request (an index lookup), else why not. */
  checkEcg(request: EcgRequest, signal?: AbortSignal): Promise<string | null>;
  close(): void;
}

/** `aetioecg.v1.EcgService` over plaintext gRPC. Responses parsed, never cast. */
export function createGrpcEcgClient(address: string): EcgClient {
  const { call, close } = createGrpcService(
    ECG_PROTO,
    "aetioecg.v1.EcgService",
    address,
    DEADLINE_MS
  );

  const wire = ({ statements, sex, age, heartRate }: EcgRequest) => ({
    statements,
    sex: sex ? `SEX_${sex.toUpperCase()}` : "SEX_UNSPECIFIED",
    ...(age !== null && { age }),
    ...(heartRate !== null && { heartRate }),
    // iluvi stores only parts whose content it can sniff: SVG is refused.
    format: "IMAGE_FORMAT_PNG",
  });

  return {
    listOptions: async () =>
      EcgOptionsSchema.parse(await call("ListOptions", {})),
    getEcg: async (request, signal) => {
      const ecg = EcgSchema.parse(await call("GetEcg", wire(request), signal));
      return new Uint8Array(ecg.image); // copy: a Buffer may share a pooled ArrayBuffer
    },
    checkEcg: async (request, signal) => {
      const check = EcgCheckSchema.parse(
        await call("CheckEcg", wire(request), signal)
      );
      return check.available ? null : check.reason || "unavailable";
    },
    close,
  };
}
