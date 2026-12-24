/**
 * Pull only a Postgres error code for logs. Error messages and details can
 * include row values (for example a unique-constraint message), so they must
 * not be written to logs or returned to the model.
 */

/** The Postgres SQLSTATE on a thrown error, when it has one. */
export function dbErrorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const value = (error as { code?: unknown }).code;
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function logDbError(context: string, error: unknown): void {
  const code = dbErrorCode(error) ?? "unknown";
  console.error(`${context} (Postgres code ${code})`);
}
