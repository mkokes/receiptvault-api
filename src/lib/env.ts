export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

/** Comma-separated, case-insensitive email allowlist shared by the pre-sign-up trigger and the API. */
export function allowedEmails(): Set<string> {
  return new Set(
    requireEnv("ALLOWED_EMAILS")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}
