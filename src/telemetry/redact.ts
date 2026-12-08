import fsSync from "node:fs";
import fs from "node:fs/promises";

export const MAX_TELEMETRY_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
export const MAX_RETROSPECTIVE_FILE_BYTES = 2 * 1024 * 1024;

const PEM_PGP_BLOCK_RE =
  /-----BEGIN (?:[A-Z0-9 ]+ )?(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g;
const PEM_PGP_HEADER_RE =
  /-----BEGIN (?:[A-Z0-9 ]+ )?(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[^\r\n]*/g;
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}\b/gi;
const GITHUB_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const SK_TOKEN_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g;
const STRIPE_KEY_RE = /\b[rs]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const AWS_ACCESS_KEY_RE = /\b(?:AKIA|ASIA|AROA|AIDA)[0-9A-Z]{16}\b/g;
const AWS_SECRET_ASSIGN_RE =
  /\b(AWS_SECRET_ACCESS_KEY|aws_secret_access_key|secret_access_key|SecretAccessKey)\s*([:=])\s*(["']?)[A-Za-z0-9/+=]{30,}\3/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g;
const NPM_TOKEN_RE = /\bnpm_[A-Za-z0-9]{20,}\b/g;
const SENDGRID_TOKEN_RE = /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g;
const PYPI_TOKEN_RE = /\bpypi-AgEI[A-Za-z0-9_-]{20,}\b/g;
const HF_TOKEN_RE = /\bhf_[A-Za-z0-9]{20,}\b/g;
const TWILIO_TOKEN_RE = /\bSK[0-9a-fA-F]{32}\b/g;
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const CREDENTIALED_URI_RE =
  /\b((?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|jdbc:[a-z0-9:+_-]+):\/\/[^:\s/@"'`]+:)[^@\s/"'`]+(@)/gi;
const ENV_SECRET_ASSIGN_RE =
  /(?<![A-Za-z0-9_])((?:[A-Z][A-Z0-9_]{0,63})?(?:SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET)(?:_[A-Z0-9]+)*)=(["']?)(?!true\b|false\b|null\b|undefined\b|\[REDACTED\]|(?:YOUR_[A-Z0-9_]+|CHANGE_?ME|REPLACE_?ME|PLACEHOLDER)(?=$|[\s"'`,;|&)])|process\.env\.|import\.meta\.env\.|args\.|params\.|options\.)([^\s"'`<>{}\[\]()]{8,})\2(?![^\s"'`,;|&)])/g;

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:authorization|x-api-key|api[-_]?key|password|passwd|secret|client[-_]?secret|private[-_]?key|access[-_]?key|aws[-_]?secret[-_]?access[-_]?key|auth[-_]?token|refresh[-_]?token|access[-_]?token)$/i;

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Redacts high-confidence secrets, tokens, private key blocks, credentialed URIs,
 * and .env-style secret assignments from arbitrary telemetry text.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;

  return text
    .replace(PEM_PGP_BLOCK_RE, "[REDACTED]")
    .replace(PEM_PGP_HEADER_RE, "[REDACTED]")
    .replace(AUTH_HEADER_RE, (_m, scheme: string) => `${scheme} [REDACTED]`)
    .replace(GITHUB_TOKEN_RE, "[REDACTED]")
    .replace(SK_TOKEN_RE, "[REDACTED]")
    .replace(STRIPE_KEY_RE, "[REDACTED]")
    .replace(GOOGLE_API_KEY_RE, "[REDACTED]")
    .replace(AWS_ACCESS_KEY_RE, "[REDACTED]")
    .replace(
      AWS_SECRET_ASSIGN_RE,
      (_m, key: string, sep: string, quote: string) =>
        `${key}${sep}${quote}[REDACTED]${quote}`,
    )
    .replace(SLACK_TOKEN_RE, "[REDACTED]")
    .replace(NPM_TOKEN_RE, "[REDACTED]")
    .replace(SENDGRID_TOKEN_RE, "[REDACTED]")
    .replace(PYPI_TOKEN_RE, "[REDACTED]")
    .replace(HF_TOKEN_RE, "[REDACTED]")
    .replace(TWILIO_TOKEN_RE, "[REDACTED]")
    .replace(JWT_RE, "[REDACTED]")
    .replace(CREDENTIALED_URI_RE, "$1[REDACTED]$2")
    .replace(
      ENV_SECRET_ASSIGN_RE,
      (match, key: string, quote: string, val: string) => {
        if (/^(?:true|false|null|undefined|\[REDACTED\])$/i.test(val)) {
          return match;
        }
        return `${key}=${quote}[REDACTED]${quote}`;
      },
    );
}

function redactJsonInner(
  val: unknown,
  ancestors: Set<object>,
  cache: WeakMap<object, unknown>,
): unknown {
  if (typeof val === "string") {
    return redactSecrets(val);
  }
  if (val === null || typeof val !== "object") {
    return val;
  }
  if (ancestors.has(val)) {
    return "[Circular]";
  }
  if (cache.has(val)) {
    return cache.get(val);
  }

  ancestors.add(val);
  try {
    if (Array.isArray(val)) {
      const out = val.map((item) => redactJsonInner(item, ancestors, cache));
      cache.set(val, out);
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_JSON_KEYS.has(k)) continue;
      if (typeof v === "string" && SENSITIVE_OBJECT_KEY_RE.test(k) && v.trim().length > 0) {
        if (/^(Bearer|Basic)\s+/i.test(v)) {
          const scheme = v.split(/\s+/, 1)[0]!;
          out[k] = `${scheme} [REDACTED]`;
        } else {
          out[k] = "[REDACTED]";
        }
        continue;
      }
      out[k] = redactJsonInner(v, ancestors, cache);
    }
    cache.set(val, out);
    return out;
  } finally {
    ancestors.delete(val);
  }
}

/**
 * Recursively redacts secret strings and sensitive object fields in JSON-like values.
 */
export function redactJsonValue(val: unknown): unknown {
  return redactJsonInner(val, new Set<object>(), new WeakMap<object, unknown>());
}

/**
 * Checks via `fs.lstat` that `filePath` exists, is NOT a symlink, and is a regular file.
 * Returns the Stats object or `null` if missing, a symlink, or non-regular.
 */
export async function lstatRegularFile(
  filePath: string,
): Promise<fsSync.Stats | null> {
  try {
    const lst = await fs.lstat(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return null;
    }
    return lst;
  } catch {
    return null;
  }
}

/**
 * Safely reads a regular non-symlink UTF-8 file up to `maxBytes`.
 * When `tailOnOverflow` is true and the file exceeds `maxBytes`, reads only the
 * trailing `maxBytes` window aligned cleanly to the first newline boundary.
 */
export async function readBoundedRegularFile(
  filePath: string,
  maxBytes = MAX_TELEMETRY_TRANSCRIPT_BYTES,
  opts?: { tailOnOverflow?: boolean },
): Promise<string | null> {
  const lst = await lstatRegularFile(filePath);
  if (!lst) return null;

  if (lst.size === 0) return "";

  const tailOnOverflow = opts?.tailOnOverflow === true;
  if (lst.size > maxBytes && !tailOnOverflow) {
    return null;
  }

  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const fst = await fh.stat();
    if (!fst.isFile()) return null;

    if (fst.size <= maxBytes) {
      const buf = Buffer.allocUnsafe(fst.size);
      let totalRead = 0;
      while (totalRead < fst.size) {
        const { bytesRead } = await fh.read(
          buf,
          totalRead,
          fst.size - totalRead,
          totalRead,
        );
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      return buf.subarray(0, totalRead).toString("utf8");
    }

    if (!tailOnOverflow) {
      return null;
    }

    const offset = fst.size - maxBytes;
    const buf = Buffer.allocUnsafe(maxBytes);
    let totalRead = 0;
    while (totalRead < maxBytes) {
      const { bytesRead } = await fh.read(
        buf,
        totalRead,
        maxBytes - totalRead,
        offset + totalRead,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    const text = buf.subarray(0, totalRead).toString("utf8");
    const firstNl = text.indexOf("\n");
    return firstNl >= 0 ? text.slice(firstNl + 1) : text;
  } catch {
    return null;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}
