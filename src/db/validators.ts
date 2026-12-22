export function escSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

export function assertPositiveInt(value: unknown, label: string): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return n;
}

export function safeClickHouseQueryId(value: unknown): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed || !/^[A-Za-z0-9._:-]+$/.test(trimmed)) {
    throw new Error(`Invalid ClickHouse query_id: ${value}`);
  }
  return trimmed;
}
