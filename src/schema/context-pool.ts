import { z } from "zod";
import { SafeRelativePosixPathSchema } from "./team.js";
import { IdeSourceSchema } from "./telemetry.js";

export const CONTEXT_POOL_SCHEMA_VERSION = 1 as const;
export const CONTEXT_POOL_DEFAULT_MAX_ENTRIES = 250;
export const CONTEXT_POOL_MIN_MAX_ENTRIES = 1;
export const CONTEXT_POOL_MAX_MAX_ENTRIES = 1000;
export const CONTEXT_POOL_MAX_KEY_CHARS = 180;
export const CONTEXT_POOL_MAX_TITLE_CHARS = 200;
export const CONTEXT_POOL_MAX_SUMMARY_CHARS = 8192;
export const CONTEXT_POOL_MAX_SUMMARY_BYTES = 16384;
export const CONTEXT_POOL_MAX_TAGS = 24;
export const CONTEXT_POOL_MAX_FILES_PER_ENTRY = 64;
export const CONTEXT_POOL_DEFAULT_TTL_SECONDS = 86_400;
export const CONTEXT_POOL_MIN_TTL_SECONDS = 60;
export const CONTEXT_POOL_MAX_TTL_SECONDS = 2_592_000;
export const CONTEXT_POOL_DEFAULT_PACK_MAX_TOKENS = 4096;
export const CONTEXT_POOL_MIN_PACK_MAX_TOKENS = 256;
export const CONTEXT_POOL_MAX_PACK_MAX_TOKENS = 65_536;
export const GEMINI_IMPLICIT_CACHE_MIN_TOKENS = 4096;

export const CONTEXT_POOL_ENTRY_KINDS = [
  "architecture_note",
  "fact",
  "symbol_map",
  "file_digest",
  "check_result",
] as const;

export const ContextPoolEntryKindSchema = z.enum(CONTEXT_POOL_ENTRY_KINDS);
export type ContextPoolEntryKind = z.infer<typeof ContextPoolEntryKindSchema>;

export const CONTEXT_POOL_KIND_PRIORITY: Record<ContextPoolEntryKind, number> = {
  architecture_note: 0,
  fact: 1,
  symbol_map: 2,
  file_digest: 3,
  check_result: 4,
};

export const ContextPoolFreshnessStatusSchema = z.enum([
  "fresh",
  "stale",
  "expired",
]);
export type ContextPoolFreshnessStatus = z.infer<
  typeof ContextPoolFreshnessStatusSchema
>;

const CONTEXT_POOL_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;

/**
 * Normalizes and validates a context pool entry key.
 * Blocks control characters, '..' path segments, drive letters, and empty/oversized keys.
 */
export function normalizeContextPoolKey(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("Context pool key must be a string.");
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error("Context pool key must not contain control characters.");
  }
  let key = raw.trim().replace(/\\/g, "/");
  if (/^[A-Za-z]:/.test(key)) {
    throw new Error("Context pool key must not contain a drive letter prefix.");
  }
  while (key.startsWith("./")) {
    key = key.slice(2);
  }
  key = key.replace(/^\/+|\/+$/g, "");
  key = key.replace(/\/+/g, "/");
  key = key.replace(/\s+/g, "-");
  if (/^[A-Za-z]:/.test(key)) {
    throw new Error("Context pool key must not contain a drive letter prefix.");
  }
  if (!key) {
    throw new Error("Context pool key must not be empty.");
  }
  if (key.length > CONTEXT_POOL_MAX_KEY_CHARS) {
    throw new Error(
      `Context pool key exceeds ${CONTEXT_POOL_MAX_KEY_CHARS} characters.`,
    );
  }
  const segments = key.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new Error("Context pool key must not contain '..' path segments.");
  }
  if (!CONTEXT_POOL_KEY_RE.test(key)) {
    throw new Error(
      "Context pool key must start with an alphanumeric character and contain only letters, digits, '.', '_', ':', '/', or '-'.",
    );
  }
  return key;
}

export const ContextPoolKeySchema = z
  .string()
  .min(1)
  .max(CONTEXT_POOL_MAX_KEY_CHARS)
  .transform((raw, ctx) => {
    try {
      return normalizeContextPoolKey(raw);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          err instanceof Error ? err.message : "Invalid context pool key.",
      });
      return z.NEVER;
    }
  });

export const ContextPoolFileRefSchema = z.object({
  path: SafeRelativePosixPathSchema,
  mtimeMs: z.number().nonnegative(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ContextPoolFileRef = z.infer<typeof ContextPoolFileRefSchema>;

export const ContextPoolAuthorSchema = z
  .object({
    agentId: z.string().min(1).max(128).optional(),
    role: z.string().min(1).max(64).optional(),
    ide: IdeSourceSchema.optional(),
    sessionId: z.string().min(1).max(160).optional(),
  })
  .passthrough();
export type ContextPoolAuthor = z.infer<typeof ContextPoolAuthorSchema>;

export const ContextPoolEntrySchema = z
  .object({
    key: ContextPoolKeySchema,
    kind: ContextPoolEntryKindSchema,
    title: z.string().min(1).max(CONTEXT_POOL_MAX_TITLE_CHARS),
    summary: z
      .string()
      .min(1)
      .max(CONTEXT_POOL_MAX_SUMMARY_CHARS)
      .refine(
        (s) => Buffer.byteLength(s, "utf8") <= CONTEXT_POOL_MAX_SUMMARY_BYTES,
        {
          message: `summary exceeds ${CONTEXT_POOL_MAX_SUMMARY_BYTES} UTF-8 bytes`,
        },
      ),
    tags: z
      .array(z.string().min(1).max(64))
      .max(CONTEXT_POOL_MAX_TAGS)
      .default([]),
    files: z
      .array(ContextPoolFileRefSchema)
      .max(CONTEXT_POOL_MAX_FILES_PER_ENTRY)
      .default([]),
    sprint: z.string().min(1).max(64).optional(),
    itemId: z.string().min(1).max(64).optional(),
    createdBy: ContextPoolAuthorSchema.default({}),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    expiresAt: z.string().min(1),
    tokenEstimate: z.number().int().nonnegative(),
    sourceTokensEstimate: z.number().int().nonnegative().optional(),
    hitCount: z.number().int().nonnegative().default(0),
    lastHitAt: z.string().min(1).optional(),
  })
  .passthrough();
export type ContextPoolEntry = z.infer<typeof ContextPoolEntrySchema>;

export const ContextPoolStatsSchema = z
  .object({
    puts: z.number().int().nonnegative().default(0),
    hits: z.number().int().nonnegative().default(0),
    misses: z.number().int().nonnegative().default(0),
    staleInvalidations: z.number().int().nonnegative().default(0),
    packBuilds: z.number().int().nonnegative().default(0),
    estimatedTokensSaved: z.number().int().nonnegative().default(0),
    lastUpdatedAt: z.string().min(1),
  })
  .passthrough();
export type ContextPoolStats = z.infer<typeof ContextPoolStatsSchema>;

export const ContextPoolSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    projectId: z.string().min(1),
    maxEntries: z
      .number()
      .int()
      .min(CONTEXT_POOL_MIN_MAX_ENTRIES)
      .max(CONTEXT_POOL_MAX_MAX_ENTRIES)
      .default(CONTEXT_POOL_DEFAULT_MAX_ENTRIES),
    entries: z.array(ContextPoolEntrySchema).default([]),
    stats: ContextPoolStatsSchema,
  })
  .passthrough();
export type ContextPool = z.infer<typeof ContextPoolSchema>;

export const ContextPackResultSchema = z.object({
  schemaVersion: z.literal(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  packMarkdown: z.string(),
  entryKeys: z.array(z.string()),
  entryCount: z.number().int().nonnegative(),
  skippedStaleKeys: z.array(z.string()),
  omittedOverBudgetKeys: z.array(z.string()),
  tokenEstimate: z.number().int().nonnegative(),
  maxTokens: z.number().int().positive(),
  meetsGeminiImplicitCacheFloor: z.boolean(),
});
export type ContextPackResult = z.infer<typeof ContextPackResultSchema>;

/**
 * Deterministic UTF-8 byte-based token estimator (~4 bytes/token).
 */
export function estimateTextTokens(text: string): number {
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes === 0 ? 0 : Math.max(1, Math.ceil(bytes / 4));
}

/**
 * Computes conservative tokens saved per hit, clamped at >= 0.
 */
export function calculateSavedTokensPerHit(
  entry: Pick<ContextPoolEntry, "tokenEstimate" | "sourceTokensEstimate">,
): number {
  const baseline = entry.sourceTokensEstimate ?? entry.tokenEstimate * 3;
  return Math.max(0, baseline - entry.tokenEstimate);
}

/**
 * Error thrown when a secret or credential pattern is detected in context pool input.
 * Never echoes matched secret bytes.
 */
export class ContextPoolSecretError extends Error {
  readonly code = "CONTEXT_POOL_SECRET_REJECTED" as const;
  readonly ruleId: string;
  readonly field: string;

  constructor(ruleId: string, field: string) {
    super(
      `Rejected context pool write: potential secret detected (rule=${ruleId}, field=${field}). Remove credentials before storing.`,
    );
    this.name = "ContextPoolSecretError";
    this.ruleId = ruleId;
    this.field = field;
  }
}

export const CONTEXT_POOL_SECRET_RULES: ReadonlyArray<{
  ruleId: string;
  pattern: RegExp;
}> = [
  {
    ruleId: "github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    ruleId: "provider_sk_key",
    pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    ruleId: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    ruleId: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA|AROA|AIDA)[0-9A-Z]{16}\b/,
  },
  {
    ruleId: "private_key_pem",
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    ruleId: "bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
  },
  {
    ruleId: "slack_token",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  },
  {
    ruleId: "npm_token",
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/,
  },
  {
    ruleId: "stripe_live_key",
    pattern: /\b[rs]k_live_[0-9A-Za-z]{16,}\b/,
  },
  {
    ruleId: "url_basic_auth",
    pattern:
      /(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|jdbc:[a-z0-9:+_-]+):\/\/[^:\s/@"'`]+:[^@\s/"'`]+@/i,
  },
  {
    ruleId: "aws_secret_access_key",
    pattern:
      /\b(?:AWS_SECRET_ACCESS_KEY|aws_secret_access_key|secret_access_key|SecretAccessKey)\s*[:=]\s*["']?[A-Za-z0-9/+=]{30,}["']?\b/,
  },
  {
    ruleId: "jwt_token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    ruleId: "env_secret_assignment",
    pattern:
      /(?<![A-Za-z0-9_])(?:[A-Z][A-Z0-9_]{0,63})?(?:SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET)(?:_[A-Z0-9]+)*=(["']?)(?!true\b|false\b|null\b|undefined\b|\[REDACTED\]|(?:YOUR_[A-Z0-9_]+|CHANGE_?ME|REPLACE_?ME|PLACEHOLDER)(?=$|[\s"'`,;|&)])|process\.env\.|import\.meta\.env\.|args\.|params\.|options\.)([^\s"'`<>{}\[\]()]{8,})\1(?![^\s"'`,;|&)])/,
  },
  {
    ruleId: "pgp_private_key",
    pattern: /-----BEGIN PGP PRIVATE KEY BLOCK-----/,
  },
  {
    ruleId: "sendgrid_token",
    pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/,
  },
  {
    ruleId: "twilio_token",
    pattern: /\bSK[0-9a-fA-F]{32}\b/,
  },
  {
    ruleId: "pypi_token",
    pattern: /\bpypi-AgEI[A-Za-z0-9_-]{20,}\b/,
  },
  {
    ruleId: "huggingface_token",
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/,
  },
];

function checkFieldForSecrets(field: string, value: string | undefined): void {
  if (!value) return;
  for (const rule of CONTEXT_POOL_SECRET_RULES) {
    if (rule.pattern.test(value)) {
      throw new ContextPoolSecretError(rule.ruleId, field);
    }
  }
}

/**
 * Scans context pool entry fields for high-confidence secret/credential patterns.
 * Throws ContextPoolSecretError (reporting only ruleId + field name) if matched.
 */
export function assertNoSecretsInContextPoolInput(fields: {
  key?: string;
  title?: string;
  summary?: string;
  tags?: readonly string[];
  sprint?: string;
  itemId?: string;
  createdBy?: {
    agentId?: string;
    agentLabel?: string;
    role?: string;
    ide?: string;
    sessionId?: string;
  };
}): void {
  checkFieldForSecrets("key", fields.key);
  checkFieldForSecrets("title", fields.title);
  checkFieldForSecrets("summary", fields.summary);
  checkFieldForSecrets("sprint", fields.sprint);
  checkFieldForSecrets("itemId", fields.itemId);
  if (fields.createdBy) {
    checkFieldForSecrets("createdBy.agentId", fields.createdBy.agentId);
    checkFieldForSecrets("createdBy.agentLabel", fields.createdBy.agentLabel);
    checkFieldForSecrets("createdBy.role", fields.createdBy.role);
    checkFieldForSecrets("createdBy.sessionId", fields.createdBy.sessionId);
  }
  if (fields.tags) {
    for (let i = 0; i < fields.tags.length; i++) {
      checkFieldForSecrets(`tags[${i}]`, fields.tags[i]);
    }
  }
}
