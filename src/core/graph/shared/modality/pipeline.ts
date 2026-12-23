import type { ContentPart } from "@/core/graph/shared/domain/ContentPart.js";
import type { Logger } from "@/core/graph/runtime.js";
import { findModalityProvider } from "./registry.js";
import type {
  ModalityPlan,
  ModalityProvider,
  PlannedPart,
  RenderContext,
} from "./ports.js";

/**
 * Every field registers "text", and it renders `alt` in the request language,
 * so translate-out's byte-identical `value` rule holds for a fallback part.
 */
export const FALLBACK_PROVIDER_ID = "text";

/** One planned request's position in the final, per-unit part arrays. */
type Slot = { unitKey: string; index: number; request: PlannedPart };

/**
 * Renders a field's plan: flattens unit requests, groups by provider id
 * ACROSS units, one `render` call per provider with its whole batch, scatters
 * results back in PLANNED order, never completion order.
 *
 * ONLY place a `ContentPart` is constructed.
 *
 * Provider throws or unknown id: logged, and its parts re-rendered from `alt`
 * by the field's "text" provider, in one batch, at their planned positions
 * (a failed "text" slot is not retried). No "text" provider, or it throws:
 * logged, parts dropped. Unit left with zero parts throws (empty field is
 * invalid). Caller passes its own `Logger`; `GraphRuntime` not reachable here.
 */
export async function renderPlan(
  providers: ModalityProvider<unknown>[],
  plan: ModalityPlan,
  ctx: RenderContext | undefined,
  log: Logger
): Promise<Record<string, ContentPart[]>> {
  const byProvider = groupByProvider(plan);

  // Pre-sized per unit: failure leaves sparse array, planned order survives.
  const rendered = new Map<string, (ContentPart | undefined)[]>(
    Object.entries(plan).map(([unitKey, requests]) => [
      unitKey,
      new Array<ContentPart | undefined>(requests.length),
    ])
  );

  const renderVia = async (
    provider: ModalityProvider<unknown>,
    providerSlots: Slot[]
  ) => {
    const buffers = await provider.render(
      providerSlots.map((slot) => ({
        // Absent only for an empty-input provider (composition.ts).
        input: slot.request.input ?? {},
        alt: slot.request.alt,
      })),
      ctx ?? {}
    );
    providerSlots.forEach((slot, i) => {
      rendered.get(slot.unitKey)![slot.index] = {
        type: provider.mime,
        value: buffers[i]!,
        alt: slot.request.alt,
      };
    });
  };

  const failed: Slot[] = [];
  await Promise.all(
    [...byProvider.entries()].map(async ([providerId, providerSlots]) => {
      const provider = findModalityProvider(providers, providerId);
      const fallback =
        providerId === FALLBACK_PROVIDER_ID
          ? "its parts were dropped"
          : `${providerSlots.length} part(s) re-rendered by "${FALLBACK_PROVIDER_ID}" from alt`;
      if (!provider) {
        log.warn(
          `[modality] provider "${providerId}" is not registered; ${fallback}`
        );
      } else {
        try {
          await renderVia(provider, providerSlots);
          return;
        } catch (error) {
          log.warn(
            `[modality] provider "${providerId}" failed (${
              error instanceof Error ? error.message : String(error)
            }); ${fallback}`
          );
        }
      }
      if (providerId !== FALLBACK_PROVIDER_ID) failed.push(...providerSlots);
    })
  );

  if (failed.length > 0) {
    const text = findModalityProvider(providers, FALLBACK_PROVIDER_ID);
    try {
      if (!text) throw new Error("no provider registered");
      // Text takes no input; only alt carries over.
      await renderVia(
        text,
        failed.map((slot) => ({
          ...slot,
          request: { ...slot.request, input: {} },
        }))
      );
    } catch (error) {
      log.error(
        `[modality] fallback provider "${FALLBACK_PROVIDER_ID}" failed (${
          error instanceof Error ? error.message : String(error)
        }); ${failed.length} planned part(s) were dropped`
      );
    }
  }

  const result: Record<string, ContentPart[]> = {};
  for (const [unitKey, parts] of rendered) {
    const defined = parts.filter((p): p is ContentPart => p !== undefined);
    if (defined.length === 0) {
      throw new Error(
        `Modality rendering produced zero parts for content unit "${unitKey}" — every planned provider for it failed or was unregistered.`
      );
    }
    result[unitKey] = defined;
  }
  return result;
}

function groupByProvider(plan: ModalityPlan): Map<string, Slot[]> {
  const byProvider = new Map<string, Slot[]>();
  for (const [unitKey, requests] of Object.entries(plan)) {
    requests.forEach((request, index) => {
      const forProvider = byProvider.get(request.provider);
      const slot = { unitKey, index, request };
      if (forProvider) forProvider.push(slot);
      else byProvider.set(request.provider, [slot]);
    });
  }
  return byProvider;
}

/**
 * Dry-runs every provider that has `validate` over its slice of the plan.
 * Null: nothing failed (or nothing could tell). Else one message for the
 * planner's retry. A throwing or ill-sized `validate` is logged and trusted.
 */
export async function checkPlan(
  providers: ModalityProvider<unknown>[],
  plan: ModalityPlan,
  ctx: RenderContext | undefined,
  log: Logger
): Promise<string | null> {
  const lines = await Promise.all(
    [...groupByProvider(plan).entries()].map(async ([providerId, slots]) => {
      const provider = findModalityProvider(providers, providerId);
      const own: string[] = [];
      if (!provider?.validate) return own;
      try {
        const reasons = await provider.validate(
          slots.map((slot) => ({
            input: slot.request.input ?? {},
            alt: slot.request.alt,
          })),
          ctx ?? {}
        );
        if (reasons.length !== slots.length)
          throw new Error(
            `returned ${reasons.length} results for ${slots.length} parts`
          );
        slots.forEach((slot, i) => {
          if (reasons[i] !== null)
            own.push(
              `- unit "${slot.unitKey}", part ${slot.index + 1} (${providerId}): ${reasons[i]}`
            );
        });
      } catch (error) {
        if (ctx?.signal?.aborted) throw error; // cancelled, not "cannot tell"
        log.warn(
          `[modality] provider "${providerId}" could not validate its plan (${
            error instanceof Error ? error.message : String(error)
          }); trusting it`
        );
        own.length = 0;
      }
      return own;
    })
  );
  const failures = lines.flat();
  return failures.length === 0
    ? null
    : `Some planned parts cannot be rendered by their provider. Change their input, or use another provider, keeping each alt:\n${failures.join("\n")}`;
}

/** In a planner's retry: throw the check's message so the next attempt sees it; on the last attempt, warn and keep the plan (renderPlan falls back). */
export async function assertPlanRenderable(
  providers: ModalityProvider<unknown>[],
  plan: ModalityPlan,
  ctx: RenderContext | undefined,
  log: Logger,
  lastAttempt: boolean
): Promise<void> {
  const problem = await checkPlan(providers, plan, ctx, log);
  if (!problem) return;
  if (!lastAttempt) throw new Error(problem);
  log.warn(`[modality] keeping a plan that fails validation: ${problem}`);
}
