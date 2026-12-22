import type { DbEngine } from "../types/session";

export type SqlTokenType =
  | "keyword"
  | "string"
  | "number"
  | "comment"
  | "bind"
  | "operator"
  | "plain";

export interface SqlToken {
  type: SqlTokenType;
  text: string;
}

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL", "TRUE", "FALSE",
  "AS", "ON", "USING", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS",
  "GROUP", "BY", "ORDER", "ASC", "DESC", "NULLS", "FIRST", "LAST", "HAVING",
  "LIMIT", "OFFSET", "TOP", "FETCH", "NEXT", "ROW", "ROWS", "ONLY", "PERCENT",
  "UNION", "ALL", "INTERSECT", "EXCEPT", "MINUS", "DISTINCT", "UNIQUE",
  "WITH", "RECURSIVE", "MATERIALIZED", "CASE", "WHEN", "THEN", "ELSE", "END",
  "EXISTS", "ANY", "SOME", "BETWEEN", "LIKE", "ILIKE", "SIMILAR", "TO", "ESCAPE",
  "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "MERGE", "MATCHED",
  "CREATE", "ALTER", "DROP", "TRUNCATE", "REPLACE", "TABLE", "VIEW", "INDEX",
  "OVER", "PARTITION", "RANGE", "UNBOUNDED", "PRECEDING", "FOLLOWING", "CURRENT",
  "CAST", "COALESCE", "NVL", "DECODE", "COUNT", "SUM", "AVG", "MIN", "MAX",
  "ROWNUM", "DUAL", "CONNECT", "START", "PRIOR", "LEVEL", "RETURNING",
  "BEGIN", "COMMIT", "ROLLBACK", "TRANSACTION", "SHOW", "EXPLAIN", "ANALYZE",
  "PREWHERE", "SETTINGS", "FORMAT", "KILL", "QUERY", "SYNC", "ASYNC",
]);

const MAX_HIGHLIGHT_CHARS = 40_000;
const MAX_TOKENS = 10_000;

function pushToken(tokens: SqlToken[], type: SqlTokenType, text: string) {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === type && type === "plain") {
    last.text += text;
  } else {
    tokens.push({ type, text });
  }
}

export function highlightSqlTokens(
  sql: string,
  engine?: DbEngine | null,
): SqlToken[] {
  if (!sql) return [];
  if (sql.length > MAX_HIGHLIGHT_CHARS) {
    return [{ type: "plain", text: sql }];
  }

  const allowBackslashEscape = engine === "mysql" || engine === "clickhouse";
  const tokens: SqlToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    if (tokens.length >= MAX_TOKENS) {
      return [{ type: "plain", text: sql }];
    }

    const ch = sql[i]!;
    const next = sql[i + 1];

    // Line comment: -- ...
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      const sliceEnd = end === -1 ? len : end;
      pushToken(tokens, "comment", sql.slice(i, sliceEnd));
      i = sliceEnd;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      const sliceEnd = end === -1 ? len : end + 2;
      pushToken(tokens, "comment", sql.slice(i, sliceEnd));
      i = sliceEnd;
      continue;
    }

    // Single-quoted string literal ('...' with '' escape; \' only for MySQL/ClickHouse)
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (allowBackslashEscape && sql[j] === "\\") {
          j += 2;
          continue;
        }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      pushToken(tokens, "string", sql.slice(i, j));
      i = j;
      continue;
    }

    // Quoted identifiers ("...", `...`, with doubled-quote escape)
    if (ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      pushToken(tokens, "plain", sql.slice(i, j));
      i = j;
      continue;
    }

    // SQL Server bracketed identifiers ([...], with ]] escape)
    if (ch === "[") {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === "]") {
          if (sql[j + 1] === "]") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      pushToken(tokens, "plain", sql.slice(i, j));
      i = j;
      continue;
    }

    // PostgreSQL :: type cast operator
    if (ch === ":" && next === ":") {
      pushToken(tokens, "operator", "::");
      i += 2;
      continue;
    }

    // Bind variables / placeholders: :B1, :name, $1, @param, @@SPID
    if (
      (ch === ":" && next && /[A-Za-z0-9_]/.test(next)) ||
      (ch === "$" && next && /[0-9]/.test(next)) ||
      (ch === "@" && next && /[@A-Za-z0-9_]/.test(next))
    ) {
      let j = i + 1;
      if (ch === "@" && sql[j] === "@") j++;
      while (j < len && /[A-Za-z0-9_$]/.test(sql[j]!)) {
        j++;
      }
      pushToken(tokens, "bind", sql.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      if (ch === "0" && (next === "x" || next === "X")) {
        j += 1;
        while (j < len && /[0-9a-fA-F]/.test(sql[j]!)) j++;
      } else {
        while (j < len && /[0-9.]/.test(sql[j]!)) j++;
      }
      pushToken(tokens, "number", sql.slice(i, j));
      i = j;
      continue;
    }

    // Words (keywords or identifiers)
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(sql[j]!)) {
        j++;
      }
      const word = sql.slice(i, j);
      if (SQL_KEYWORDS.has(word.toUpperCase())) {
        pushToken(tokens, "keyword", word);
      } else {
        pushToken(tokens, "plain", word);
      }
      i = j;
      continue;
    }

    // Operators & punctuation
    if (/[=<>!+\-*/%|&~(),;.:]/.test(ch)) {
      pushToken(tokens, "operator", ch);
      i++;
      continue;
    }

    // Whitespace & anything else
    pushToken(tokens, "plain", ch);
    i++;
  }

  return tokens;
}
