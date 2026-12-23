// Public surface of the modality slice.
export type {
  ModalityProvider,
  ModalityPlan,
  PlannedPart,
  RenderContext,
} from "./ports.js";
export { PlannedPartSchema, defineModalityProvider } from "./ports.js";
export {
  findModalityProvider,
  EmptyModalityRegistryError,
  type ModalityField,
  type ModalityRegistries,
} from "./registry.js";
export {
  describeProviders,
  buildCompositionSchema,
  buildUnitPlanSchema,
  allowedProviders,
  plansByKey,
} from "./composition.js";
export {
  renderPlan,
  checkPlan,
  assertPlanRenderable,
  FALLBACK_PROVIDER_ID,
} from "./pipeline.js";
