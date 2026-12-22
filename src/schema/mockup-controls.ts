import { z } from "zod";
import { SafeSlugSchema } from "./primitives.js";

const SafeDataAttrSchema = z
  .string()
  .trim()
  .regex(/^data-[a-z][a-z0-9-]{0,48}$/, "Attribute must match data-<kebab-case>")
  .optional();

const SafeCssVarSchema = z
  .string()
  .trim()
  .regex(/^--[a-zA-Z0-9_-]{1,48}$/, "CSS variable must start with --")
  .optional();

export const MockupControlOptionSchema = z.object({
  value: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(60),
});
export type MockupControlOption = z.infer<typeof MockupControlOptionSchema>;

export const MockupSegmentedControlSchema = z.object({
  id: SafeSlugSchema,
  label: z.string().trim().min(1).max(60),
  type: z.enum(["segmented", "select"]),
  options: z.array(MockupControlOptionSchema).min(2).max(16),
  default: z.string().trim().min(1).max(64),
  attr: SafeDataAttrSchema,
  shortcut: z.string().trim().min(1).max(16).optional(),
});

export const MockupToggleControlSchema = z.object({
  id: SafeSlugSchema,
  label: z.string().trim().min(1).max(60),
  type: z.literal("toggle"),
  default: z.boolean(),
  attr: SafeDataAttrSchema,
  shortcut: z.string().trim().min(1).max(16).optional(),
});

export const MockupRangeControlSchema = z.object({
  id: SafeSlugSchema,
  label: z.string().trim().min(1).max(60),
  type: z.literal("range"),
  min: z.number().finite(),
  max: z.number().finite(),
  step: z.number().positive().finite().optional(),
  unit: z.string().trim().max(12).optional(),
  default: z.number().finite(),
  attr: SafeDataAttrSchema,
  cssVar: SafeCssVarSchema,
});

export const MockupControlSchema = z.discriminatedUnion("type", [
  MockupSegmentedControlSchema,
  MockupToggleControlSchema,
  MockupRangeControlSchema,
]);
export type MockupControl = z.infer<typeof MockupControlSchema>;

export const MockupControlsBadgeSchema = z.object({
  label: z.string().trim().min(1).max(48),
  tone: z.enum(["info", "warn", "ok", "accent"]).optional(),
});
export type MockupControlsBadge = z.infer<typeof MockupControlsBadgeSchema>;

export const MockupControlsConfigSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    title: z.string().trim().min(1).max(80).optional(),
    subtitle: z.string().trim().min(1).max(120).optional(),
    hints: z.array(z.string().trim().min(1).max(100)).max(6).optional(),
    badge: MockupControlsBadgeSchema.optional(),
    controls: z.array(MockupControlSchema).max(20).default([]),
  })
  .superRefine((cfg, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < cfg.controls.length; i++) {
      const c = cfg.controls[i]!;
      if (seen.has(c.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["controls", i, "id"],
          message: `Duplicate control id "${c.id}"`,
        });
      }
      seen.add(c.id);
      if (c.type === "segmented" || c.type === "select") {
        if (!c.options.some((o) => o.value === c.default)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["controls", i, "default"],
            message: `Default value "${c.default}" must match one of options`,
          });
        }
      } else if (c.type === "range") {
        if (c.min >= c.max) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["controls", i, "max"],
            message: "Range max must be greater than min",
          });
        }
        if (c.default < c.min || c.default > c.max) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["controls", i, "default"],
            message: "Range default must be within [min, max]",
          });
        }
      }
    }
  });

export type MockupControlsConfig = z.infer<typeof MockupControlsConfigSchema>;

export const MAX_MOCKUP_CONTROLS_BYTES = 64 * 1024;
