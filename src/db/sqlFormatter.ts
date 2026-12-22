import { format, type SqlLanguage } from "sql-formatter";
import type { DbEngine } from "../types/session";

export interface FormatSqlResult {
  text: string;
  formatted: boolean;
  warning?: string;
}

export function engineToFormatterLanguage(engine: DbEngine | null): SqlLanguage {
  if (engine === "postgres") return "postgresql";
  if (engine === "oracle") return "plsql";
  if (engine === "sqlserver") return "transactsql";
  if (engine === "mysql") return "mysql";
  return "sql";
}

export function formatSessionSql(
  rawSql: string,
  engine: DbEngine | null,
): FormatSqlResult {
  const trimmed = rawSql.trim();
  if (!trimmed || trimmed === "<insufficient privilege>") {
    return { text: rawSql, formatted: false };
  }
  try {
    const formatted = format(rawSql, {
      language: engineToFormatterLanguage(engine),
      keywordCase: "upper",
      tabWidth: 2,
    });
    return { text: formatted, formatted: true };
  } catch {
    return {
      text: rawSql,
      formatted: false,
      warning: "Could not format SQL (truncated or non-standard syntax); showing raw SQL.",
    };
  }
}
