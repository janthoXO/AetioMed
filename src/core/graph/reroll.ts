import type { ContentPart } from "@/core/graph/shared/domain/ContentPart.js";
import type { Diagnosis } from "@/core/graph/shared/domain/Diagnosis.js";
import type { ProcedureRef } from "@/core/graph/shared/domain/ProcedureTree.js";
import type { OutlineSections } from "@/core/graph/shared/outline/segments.js";
import { renderPlan } from "@/core/graph/shared/modality/pipeline.js";
import type {
  ModalityField,
  ModalityRegistries,
} from "@/core/graph/shared/modality/registry.js";
import type { ModalityPlan } from "@/core/graph/shared/modality/ports.js";
import {
  boundLanguage,
  requestLanguage,
} from "@/core/graph/shared/prompt/prompt.js";
import {
  CHIEF_COMPLAINT_UNIT_KEY,
  planChiefComplaint,
} from "@/core/graph/04-case/01-presentation/chief-complaint/gateway.js";
import { generatePatient } from "@/core/graph/04-case/01-presentation/patient.gateway.js";
import { getRequestContext } from "@/core/graph/utils/context.js";
import { planAnamnesis } from "@/core/graph/04-case/01-presentation/anamnesis/gateway.js";
import { planProcedureResults } from "@/core/graph/04-case/02-procedures/results.gateway.js";
import { translateRestValues } from "@/core/graph/05-translate-out/gateway.js";
import type { GraphRuntime } from "./runtime.js";

/** Planned render requests of one unit. */
export type UnitPlan = ModalityPlan[string];

/** A unit's English plan key: chief complaint, a category, a procedure ref. */
export type UnitKey =
  | { field: "chiefComplaint" }
  | { field: "anamnesis"; category: string }
  | { field: "procedureResult"; ref: ProcedureRef };

/**
 * Regenerate below a field (#272), outside the compiled graphs: one unit's
 * planner (`plan_content` narrowed to it), then rendering of the parts the
 * caller picks. Same gateways and `renderPlan` the graphs use.
 */
export function makeRerolls(
  runtime: GraphRuntime,
  registries: ModalityRegistries,
  sandwich: boolean
) {
  // As `assembleCaseGraphs`: planners write the working language.
  const generation: GraphRuntime = sandwich
    ? { ...runtime, languageOverride: "en" }
    : runtime;

  /** Planner `alt` is working language; the client reads the request language. */
  async function altsOut(parts: ContentPart[]): Promise<ContentPart[]> {
    const language = requestLanguage();
    if (!sandwich || !language || language === "en") return parts;
    const translated = await translateRestValues(
      runtime,
      {
        values: Object.fromEntries(parts.map((p, i) => [String(i), p.alt])),
        language,
      },
      getRequestContext()
    );
    return parts.map((p, i) => ({ ...p, alt: translated[String(i)] ?? p.alt }));
  }

  return {
    /** MIME `provider` renders in `field`; `undefined` if not registered. */
    mimeOf(field: ModalityField, provider: string): string | undefined {
      return registries[field].find((p) => p.id === provider)?.mime;
    },

    /**
     * Plan one unit from `sections` (the plan's, overridden by the current
     * case). `revision`: the `revisionSection` prompt (current parts,
     * request, focus); nothing is rendered here.
     */
    async planUnit(
      unit: UnitKey,
      opts: {
        diagnosis: Diagnosis;
        outlineSections: OutlineSections;
        revision?: string | undefined;
      }
    ): Promise<UnitPlan> {
      const { outlineSections: sections, revision } = opts;
      const context = getRequestContext();
      const language = boundLanguage(generation);
      if (unit.field === "chiefComplaint")
        return (
          await planChiefComplaint(
            generation,
            language,
            {
              patient: sections.patient,
              chiefComplaint: sections.chiefComplaint,
            },
            registries.chiefComplaint,
            context,
            revision
          )
        )[CHIEF_COMPLAINT_UNIT_KEY]!;
      if (unit.field === "anamnesis")
        return (
          await planAnamnesis(
            generation,
            language,
            { patient: sections.patient, anamnesis: sections.anamnesis },
            registries.anamnesis,
            context,
            [unit.category],
            revision
          )
        )[unit.category]!;
      return (
        await planProcedureResults(
          generation,
          language,
          {
            patient: sections.patient,
            chiefComplaint: sections.chiefComplaint,
            anamnesis: sections.anamnesis,
          },
          opts.diagnosis,
          [unit.ref],
          registries.procedureResult,
          sections.procedures,
          context,
          revision
        )
      )[0]!.parts;
    },

    /** Render planned requests, `alt` translated out to the request language. */
    async render(
      field: ModalityField,
      requests: UnitPlan
    ): Promise<ContentPart[]> {
      const rendered = await renderPlan(
        registries[field],
        { unit: requests },
        getRequestContext(),
        runtime.log
      );
      return altsOut(rendered.unit!);
    },

    /** Patient again from its plan section; `revision`: current patient + request. */
    patient(section: string, revision?: string) {
      return generatePatient(runtime, section, getRequestContext(), revision);
    },
  };
}

export type Rerolls = ReturnType<typeof makeRerolls>;
