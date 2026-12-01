import type { CurrentCase, Regenerate } from "@/api/index.js";
import type { Case } from "@/core/graph/shared/domain/Case.js";
import {
  altOf,
  type ContentPart,
} from "@/core/graph/shared/domain/ContentPart.js";
import type { Difficulty } from "@/core/graph/shared/domain/Difficulty.js";
import type { GenerationFlag } from "@/core/graph/shared/domain/GenerationFlags.js";
import type { Patient } from "@/core/graph/shared/domain/Patient.js";
import {
  leaves,
  type ProcedureRef,
} from "@/core/graph/shared/domain/ProcedureTree.js";
import {
  outlineSections,
  type OutlineSections,
} from "@/core/graph/shared/outline/segments.js";
import { revisionSection } from "@/core/graph/shared/prompt/prompt.js";
import { retry } from "@/core/graph/shared/prompt/retry.js";
import { requestLanguage } from "@/core/graph/shared/prompt/prompt.js";
import type { GraphAppContext } from "./graph/appContext.js";
import { AppError } from "./graph/errors/AppError.js";
import type { UnitKey } from "./graph/reroll.js";
import type { CasePath, GenerationContext } from "./generationContext.js";

/**
 * One regenerated piece of a case: the new value at `path` (domain shape;
 * the transports wire-encode it). `changedParts`: which parts of a unit
 * `value` replaces (`value[k]` is part `changedParts[k]`), when not all.
 */
export type CasePiece = {
  path: CasePath;
  changedParts?: number[];
  value: NonNullable<Case[keyof Case]> | ContentPart[] | ContentPart;
};

/** A path the request cannot address: unknown unit, or no current content for it. */
export class InvalidPathError extends AppError {
  constructor(path: CasePath, why: string) {
    super(
      `Cannot regenerate ${JSON.stringify(path)}: ${why}`,
      "INVALID_PATH",
      400
    );
  }
}

/** The planner left the part path (count or MIME changed) on every attempt. */
class OffPathError extends AppError {
  constructor(why: string) {
    super(`The planner did not keep to the part: ${why}`, "OFF_PATH", 502);
  }
}

const MODALITY_FIELD = {
  chiefComplaint: "chiefComplaint",
  anamnesis: "anamnesis",
  procedures: "procedureResult",
} as const;

type PartsField = keyof typeof MODALITY_FIELD;
type CurrentParts = NonNullable<CurrentCase["chiefComplaint"]>;

/** A reroll is a refine asking for this. */
const ALTERNATIVE =
  "Write an alternative version with different concrete details and wording; keep every fact the outline sections fix.";

function patientText(p: Patient): string {
  return `Name: ${p.name}\nAge: ${p.age}\nGender: ${p.gender}\nHeight: ${p.height} cm\nWeight: ${p.weight} kg`;
}

/**
 * The plan's sections with the current case written over them: the case is
 * the truth, the plan only fills what it lacks (as `altOf` in `renderCase`).
 * `skip`: a field regenerated from the plan reads its own section.
 */
export function sectionsOf(
  plan: GenerationContext["plan"],
  current: CurrentCase | undefined,
  skip?: GenerationFlag
): OutlineSections {
  const s = outlineSections(plan);
  const use = (field: GenerationFlag) => field !== skip && current?.[field];
  return {
    ...s,
    ...(use("patient") && { patient: patientText(current!.patient!) }),
    ...(use("chiefComplaint") && {
      chiefComplaint: altOf(current!.chiefComplaint!),
    }),
    ...(use("anamnesis") && {
      anamnesis: current!
        .anamnesis!.map((a) => `### ${a.category}\n\n${altOf(a.parts)}`)
        .join("\n\n"),
    }),
  };
}

/**
 * The regenerate core (#272). One entry, run against the current case:
 * - field, no instruction: the case graph narrowed to the field, from the
 *   plan ("regenerate from plan"); every other field reads the current case;
 * - patient refine: the patient generator with the current patient;
 * - any other refine, and every unit or part path: the unit's planner with
 *   its current parts and the request ({@link regenerateUnit}).
 */
export async function regenerateEntry(
  graph: GraphAppContext,
  context: GenerationContext,
  entry: Regenerate,
  current: CurrentCase | undefined,
  difficulty: Difficulty | undefined
): Promise<CasePiece[]> {
  const path = entry.path as CasePath;
  const head = path[0] as GenerationFlag;

  if (path.length === 1 && entry.instruction === undefined) {
    const c = await graph.renderCase({
      diagnosis: context.diagnosis,
      generationFlags: [head],
      difficulty,
      outlineSections: sectionsOf(context.plan, current, head),
    });
    if (c[head] === undefined)
      throw new InvalidPathError(path, "not generated");
    return [{ path, value: c[head] }];
  }

  if (head === "patient") {
    if (!current?.patient)
      throw new InvalidPathError(path, "a refine needs `current.patient`");
    const patient = await graph.rerolls.patient(
      outlineSections(context.plan).patient,
      `Current patient:\n${patientText(current.patient)}\n\nThe case author asks: ${entry.instruction}`
    );
    return [{ path, value: patient }];
  }

  const instruction = entry.instruction ?? ALTERNATIVE;
  // Chief complaint is one unit: the field is the unit, its 2nd segment a part.
  const unitDepth = head === "chiefComplaint" ? 1 : 2;
  if (path.length > unitDepth)
    return [
      await regenerateUnit(
        graph,
        context,
        current,
        path.slice(0, unitDepth),
        instruction,
        path[unitDepth] as number
      ),
    ];
  if (path.length === unitDepth)
    return [await regenerateUnit(graph, context, current, path, instruction)];

  // Field refine: every unit the case has now.
  const units =
    head === "anamnesis"
      ? (current?.anamnesis ?? []).map((a) => [head, a.category])
      : (current?.procedures ?? []).map((p) => [head, p.code]);
  if (units.length === 0)
    throw new InvalidPathError(path, `a refine needs \`current.${head}\``);
  return Promise.all(
    units.map((unitPath) =>
      regenerateUnit(graph, context, current, unitPath, instruction)
    )
  );
}

/** A unit's English plan key and its current parts. */
function unitOf(
  graph: GraphAppContext,
  current: CurrentCase | undefined,
  unitPath: CasePath
): { key: UnitKey; parts: CurrentParts } {
  const [head, id] = unitPath as [PartsField, string | number | undefined];
  const missing = () =>
    new InvalidPathError(unitPath, "not in `current`: send the unit's parts");
  if (head === "chiefComplaint") {
    if (!current?.chiefComplaint) throw missing();
    return { key: { field: "chiefComplaint" }, parts: current.chiefComplaint };
  }
  if (head === "anamnesis") {
    const unit = current?.anamnesis?.find((a) => a.category === id);
    if (!unit) throw missing();
    return {
      key: {
        field: "anamnesis",
        category: englishCategory(graph, unit.category),
      },
      parts: unit.parts,
    };
  }
  const unit = current?.procedures?.find((p) => p.code === id);
  if (!unit) throw missing();
  return {
    key: { field: "procedureResult", ref: procedureRef(graph, unit) },
    parts: unit.parts,
  };
}

/** The catalogue category a case's (localized) one stands for; freeform: itself. */
function englishCategory(graph: GraphAppContext, category: string): string {
  const catalog = graph.runtime.catalogs.anamnesis;
  const language = requestLanguage();
  return (
    catalog
      .list()
      ?.find(
        (c) =>
          c === category ||
          (language &&
            language !== "en" &&
            catalog.fromEnglish(c, language) === category)
      ) ?? category
  );
}

/** Catalogue ref of a procedure `code`; freeform (`order`): its name, no path. */
function procedureRef(
  graph: GraphAppContext,
  unit: { code: string | number; name: string }
): ProcedureRef {
  const tree = graph.runtime.catalogs.procedures.tree();
  const hit =
    typeof unit.code === "string" && tree
      ? leaves(tree).find(({ leaf }) => leaf.code === unit.code)
      : undefined;
  return hit
    ? { path: hit.path, name: hit.leaf.name }
    : { path: [], name: unit.name };
}

/**
 * One unit through its planner (current parts + request). Code, not the
 * prompt, holds the result to the path:
 * - unit: only parts that differ from the current ones are rendered, with
 *   `changedParts`; a changed part count renders the whole unit;
 * - part (`focus`): the plan must keep the part count and the focused
 *   part's MIME (retried once with the reason, then fails); only that part
 *   is rendered and returned, every other planned part is dropped.
 */
async function regenerateUnit(
  graph: GraphAppContext,
  context: GenerationContext,
  current: CurrentCase | undefined,
  unitPath: CasePath,
  instruction: string,
  focus?: number
): Promise<CasePiece> {
  const { key, parts } = unitOf(graph, current, unitPath);
  const field = MODALITY_FIELD[unitPath[0] as PartsField];
  const { rerolls } = graph;
  const plan = (rejected?: string) =>
    rerolls.planUnit(key, {
      diagnosis: context.diagnosis,
      outlineSections: sectionsOf(context.plan, current),
      revision: revisionSection({
        instruction,
        current: parts,
        focus,
        rejected,
      }),
    });

  if (focus !== undefined) {
    const target = parts[focus];
    if (!target)
      throw new InvalidPathError([...unitPath, focus], "no such part");
    const request = await retry(
      async (_attempt, previous) => {
        const planned = await plan(previous?.message);
        if (planned.length !== parts.length)
          throw new OffPathError(
            `planned ${planned.length} parts, the unit has ${parts.length}: keep every part`
          );
        const mime = rerolls.mimeOf(field, planned[focus]!.provider);
        if (mime !== target.type)
          throw new OffPathError(
            `part ${focus} must stay ${target.type}, was planned as ${mime ?? planned[focus]!.provider}`
          );
        return planned[focus]!;
      },
      1,
      0,
      (error) => graph.runtime.log.info(`[Regenerate] ${error.message}`)
    );
    const [part] = await rerolls.render(field, [request]);
    return { path: [...unitPath, focus], value: part! };
  }

  const planned = await plan();
  if (planned.length !== parts.length)
    return { path: unitPath, value: await rerolls.render(field, planned) };
  const changed = planned.flatMap((p, i) =>
    p.alt === parts[i]!.alt &&
    rerolls.mimeOf(field, p.provider) === parts[i]!.type
      ? []
      : [i]
  );
  if (changed.length === 0)
    throw new AppError(
      "The planner kept every part as it is; try a more specific instruction",
      "UNCHANGED",
      422
    );
  return {
    path: unitPath,
    value: await rerolls.render(
      field,
      changed.map((i) => planned[i]!)
    ),
    changedParts: changed,
  };
}
