import z from "zod";

export const UserInstructionsSchema = z
  .string()
  .trim()
  .min(1)
  .max(4_000)
  .describe(
    "Additional instructions for case generation, free text in the request language. Absorbed into the plan only."
  );

export type UserInstructions = z.infer<typeof UserInstructionsSchema>;
