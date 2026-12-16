import { z } from "zod";

/**
 * Validates that a string is a safe relative POSIX path without traversal,
 * leading slashes, Windows drive letters, backslashes, or control characters.
 */
export function isSafeRelativePosixPath(value: string): boolean {
  if (!value || value.length === 0) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (value.includes("\\")) return false;
  if (value.startsWith("/")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const segments = value.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return false;
  }
  return true;
}

export const SafeRelativePosixPathSchema = z
  .string()
  .min(1)
  .refine(isSafeRelativePosixPath, {
    message:
      "Path must be a safe relative POSIX path without leading '/', drive letters, backslashes, '..', '.', or control characters.",
  });

export const SafeSlugSchema = z
  .string()
  .min(1)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, {
    message:
      "Identifier must start with an alphanumeric character and contain only letters, digits, '.', '_', or '-'.",
  })
  .refine((v) => !v.includes(".."), {
    message: "Identifier must not contain '..'.",
  });

/**
 * Safe relative POSIX path or glob pattern for architecture layer pathPatterns (max 120 chars).
 */
export function isSafeRelativePathPattern(value: string): boolean {
  if (!value || value.length === 0 || value.length > 120) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (value.includes("\\")) return false;
  if (value.startsWith("/")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  if (!/^[a-zA-Z0-9._/*?-]+$/.test(value)) return false;
  const segments = value.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return false;
  }
  return true;
}

export const SafePathPatternSchema = z
  .string()
  .min(1)
  .max(120)
  .refine(isSafeRelativePathPattern, {
    message:
      "Path pattern must be a safe relative POSIX path/glob without '..', leading '/', drive letters, or backslashes.",
  });
