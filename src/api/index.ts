// Shared request/response Zod schemas for both transports (rest, nats).

export {
  makeCaseGenerationRequestSchemas,
  parseCaseGenerationRequest,
  ACTIONS,
  type Action,
  type CaseGenerationRequestSchemas,
  type CaseGenerationRequest,
  type RequestOf,
  type Regenerate,
  type Target,
  CasePathSchema,
} from "./CaseGenerationRequest.js";

export { CaseGenerationResponseSchema } from "./CaseGenerationResponse.js";

export { JobIdSchema } from "./JobId.js";

export { ErrorResponseSchema } from "./ErrorResponse.js";

export {
  CancelReplySchema,
  JobStatusReplySchema,
  type JobStatusReply,
} from "./JobReplies.js";

export { HealthSchema } from "./Health.js";
