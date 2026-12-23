import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const secret = z.string().regex(/^[\x21-\x7e]{24,256}$/).refine(s => s !== "replace-with-a-long-random-secret");
const userId = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const usersSchema = z.record(userId, secret);
const hash = (value: string) => createHash("sha256").update(value).digest();

export function createAuthenticator(legacy: string, configuredUsers?: string) {
  let entries: [string, string][];
  if (configuredUsers) {
    if (legacy) throw new Error("Use CASITA_USERS_JSON or CASITA_TOKEN, not both");
    let parsed: unknown;
    try { parsed = JSON.parse(configuredUsers); } catch { throw new Error("Invalid CASITA_USERS_JSON"); }
    const result = usersSchema.safeParse(parsed);
    if (!result.success) throw new Error("Invalid CASITA_USERS_JSON");
    entries = Object.entries(result.data);
    if (entries.length < 1 || entries.length > 16 || new Set(entries.map(([, token]) => token)).size !== entries.length) {
      throw new Error("Configure 1–16 household users with distinct tokens");
    }
  } else {
    if (!secret.safeParse(legacy).success) throw new Error("CASITA_TOKEN must be a non-placeholder secret of at least 24 characters");
    entries = [["legacy", legacy]];
  }
  const credentials = entries.map(([id, token]) => ({id, digest: hash("Bearer " + token)}));
  return (authorization: string | undefined): string | null => {
    const digest = hash(authorization ?? "");
    let identity: string | null = null;
    for (const credential of credentials) {
      if (timingSafeEqual(digest, credential.digest)) identity = credential.id;
    }
    return identity;
  };
}
