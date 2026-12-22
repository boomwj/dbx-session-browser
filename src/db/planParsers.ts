import type { ExecutionPlanResult, PlanNode } from "../types/session";

function num(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function str(val: unknown): string {
  return val === null || val === undefined ? "" : String(val);
}

export function pickCol(row: Record<string, unknown>, name: string): unknown {
  if (name in row) return row[name];
  const lower = name.toLowerCase();
  if (lower in row) return row[lower];
  const upper = name.toUpperCase();
  if (upper in row) return row[upper];
  const matchedKey = Object.keys(row).find((k) => k.toLowerCase() === lower);
  return matchedKey ? row[matchedKey] : undefined;
}

export function parseOracleSqlPlanRows(rows: Record<string, unknown>[]): ExecutionPlanResult {
  if (!rows.length) {
    return {
      kind: "unavailable",
      badgeLabel: "Runtime Plan Unavailable",
      nodes: [],
      rawText: "No cached cursor plan rows found in V$SQL_PLAN / GV$SQL_PLAN for this SQL_ID.",
      warnings: [],
    };
  }
  const nodes: PlanNode[] = rows.map((r) => {
    const id = str(pickCol(r, "ID"));
    const parentRaw = pickCol(r, "PARENT_ID");
    const owner = str(pickCol(r, "OBJECT_OWNER"));
    const obj = str(pickCol(r, "OBJECT_NAME"));
    const access = str(pickCol(r, "ACCESS_PREDICATES"));
    const filter = str(pickCol(r, "FILTER_PREDICATES"));
    const preds = [access ? `access(${access})` : "", filter ? `filter(${filter})` : ""]
      .filter(Boolean)
      .join(" | ");
    return {
      id,
      parentId: parentRaw === null || parentRaw === undefined ? null : str(parentRaw),
      depth: num(pickCol(r, "DEPTH")) ?? 0,
      operation: str(pickCol(r, "OPERATION")),
      options: str(pickCol(r, "OPTIONS")) || undefined,
      objectName: obj ? (owner ? `${owner}.${obj}` : obj) : undefined,
      cost: num(pickCol(r, "COST")),
      rows: num(pickCol(r, "CARDINALITY")),
      bytes: num(pickCol(r, "BYTES")),
      extra: preds || undefined,
    };
  });

  const rawText = nodes
    .map((n) => {
      const indent = "  ".repeat(Math.max(0, n.depth));
      const op = [n.operation, n.options].filter(Boolean).join(" ");
      const obj = n.objectName ? ` [${n.objectName}]` : "";
      const stats = [
        n.cost !== null && n.cost !== undefined ? `cost=${n.cost}` : "",
        n.rows !== null && n.rows !== undefined ? `rows=${n.rows}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      return `${n.id.padStart(3, " ")} | ${indent}${op}${obj}${stats ? ` (${stats})` : ""}${n.extra ? `\n      ${n.extra}` : ""}`;
    })
    .join("\n");

  return {
    kind: "runtime",
    badgeLabel: "Runtime Cached Plan (V$SQL_PLAN)",
    nodes,
    rawText,
    warnings: [],
  };
}

export function parseSqlServerShowPlanXml(xmlText: string): ExecutionPlanResult {
  if (!xmlText || !xmlText.trim()) {
    return {
      kind: "unavailable",
      badgeLabel: "Runtime Plan Unavailable",
      nodes: [],
      rawText: "No cached ShowPlanXML returned for this session.",
      warnings: [],
    };
  }

  const nodes: PlanNode[] = [];
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(xmlText, "text/xml");
      const relOps = Array.from(doc.getElementsByTagName("*")).filter(
        (el) => el.localName === "RelOp",
      );
      const idByElement = new Map<Element, string>();
      relOps.forEach((el, idx) => {
        idByElement.set(el, el.getAttribute("NodeId") ?? String(idx));
      });

      const depthOf = (el: Element): number => {
        let d = 0;
        let cur: Element | null = el.parentElement;
        while (cur) {
          if (cur.localName === "RelOp") d++;
          cur = cur.parentElement;
        }
        return d;
      };

      const parentRelOpId = (el: Element): string | null => {
        let cur: Element | null = el.parentElement;
        while (cur) {
          if (cur.localName === "RelOp") return idByElement.get(cur) ?? null;
          cur = cur.parentElement;
        }
        return null;
      };

      for (const el of relOps) {
        const id = idByElement.get(el) ?? "0";
        const physicalOp = el.getAttribute("PhysicalOp") || "RelOp";
        const logicalOp = el.getAttribute("LogicalOp") || "";
        const objEl = Array.from(el.getElementsByTagName("*")).find(
          (c) => c.localName === "Object",
        );
        const objParts = objEl
          ? [
              objEl.getAttribute("Database"),
              objEl.getAttribute("Schema"),
              objEl.getAttribute("Table"),
              objEl.getAttribute("Index"),
            ]
              .filter(Boolean)
              .join(".")
          : "";
        nodes.push({
          id,
          parentId: parentRelOpId(el),
          depth: depthOf(el),
          operation: physicalOp,
          options: logicalOp && logicalOp !== physicalOp ? logicalOp : undefined,
          objectName: objParts || undefined,
          cost: num(el.getAttribute("EstimatedTotalSubtreeCost")),
          rows: num(el.getAttribute("EstimateRows")),
          bytes: num(el.getAttribute("AvgRowSize")),
        });
      }
    } catch {
      // Fall back to raw XML text view if XML cannot be parsed
    }
  }

  return {
    kind: "runtime",
    badgeLabel: "Runtime Cached Plan (ShowPlanXML)",
    nodes,
    rawText: xmlText,
    warnings: nodes.length === 0 ? ["Could not parse ShowPlanXML tree; showing raw XML."] : [],
  };
}

export function parseEstimatedPlan(
  rawPlan: unknown,
  format: string,
  warnings: string[] = [],
): ExecutionPlanResult {
  const nodes: PlanNode[] = [];

  if (format === "json" && Array.isArray(rawPlan) && rawPlan[0]?.Plan) {
    let seq = 0;
    const walk = (node: Record<string, unknown>, parentId: string | null, depth: number) => {
      const id = String(++seq);
      const relation = str(node["Relation Name"]);
      const schema = str(node["Schema"]);
      const alias = str(node["Alias"]);
      const obj = relation
        ? `${schema ? `${schema}.` : ""}${relation}${alias && alias !== relation ? ` (${alias})` : ""}`
        : undefined;
      const filter = str(node["Filter"]);
      const indexCond = str(node["Index Cond"]);
      nodes.push({
        id,
        parentId,
        depth,
        operation: str(node["Node Type"] || "Node"),
        options: str(node["Join Type"] || node["Scan Direction"]) || undefined,
        objectName: obj,
        cost: num(node["Total Cost"]),
        rows: num(node["Plan Rows"]),
        bytes: num(node["Plan Width"]),
        extra: [indexCond ? `idx: ${indexCond}` : "", filter ? `filter: ${filter}` : ""]
          .filter(Boolean)
          .join(" | ") || undefined,
      });
      const plans = node["Plans"];
      if (Array.isArray(plans)) {
        for (const child of plans) {
          if (child && typeof child === "object") {
            walk(child as Record<string, unknown>, id, depth + 1);
          }
        }
      }
    };
    walk(rawPlan[0].Plan as Record<string, unknown>, null, 0);
  } else {
    // Support MySQL EXPLAIN FORMAT=JSON ({ query_block: ... } or [{ query_block: ... }])
    const mysqlRoot =
      Array.isArray(rawPlan) && rawPlan[0]?.query_block
        ? rawPlan[0].query_block
        : rawPlan && typeof rawPlan === "object" && "query_block" in rawPlan
          ? (rawPlan as Record<string, unknown>).query_block
          : null;
    if (mysqlRoot && typeof mysqlRoot === "object") {
      let seq = 0;
      const walkMySql = (
        obj: Record<string, unknown>,
        label: string,
        parentId: string | null,
        depth: number,
      ) => {
        const id = String(++seq);
        const table = obj.table as Record<string, unknown> | undefined;
        const costInfo = obj.cost_info as Record<string, unknown> | undefined;
        if (table && typeof table === "object") {
          const keyUsed = str(table.key);
          const cond = str(table.attached_condition);
          nodes.push({
            id,
            parentId,
            depth,
            operation: str(table.access_type || "TABLE").toUpperCase(),
            options: keyUsed ? `key: ${keyUsed}` : undefined,
            objectName: str(table.table_name) || undefined,
            cost: num((table.cost_info as Record<string, unknown> | undefined)?.read_cost ?? costInfo?.query_cost),
            rows: num(table.rows_examined_per_scan ?? table.rows_produced_per_join),
            extra: cond ? `filter: ${cond}` : undefined,
          });
        } else {
          nodes.push({
            id,
            parentId,
            depth,
            operation: label,
            cost: num(costInfo?.query_cost),
          });
        }
        if (Array.isArray(obj.nested_loop)) {
          for (const child of obj.nested_loop) {
            if (child && typeof child === "object") {
              walkMySql(child as Record<string, unknown>, "NESTED LOOP", id, depth + 1);
            }
          }
        }
        for (const subKey of [
          "ordering_operation",
          "grouping_operation",
          "duplicates_removal",
          "materialized_from_subquery",
          "union_result",
        ]) {
          const sub = obj[subKey];
          if (sub && typeof sub === "object") {
            walkMySql(sub as Record<string, unknown>, subKey.toUpperCase(), id, depth + 1);
          }
        }
        if (obj.query_block && typeof obj.query_block === "object") {
          walkMySql(obj.query_block as Record<string, unknown>, "QUERY BLOCK", id, depth + 1);
        }
      };
      walkMySql(mysqlRoot as Record<string, unknown>, "QUERY BLOCK", null, 0);
    }
  }

  return {
    kind: "estimated",
    badgeLabel: "Estimated Plan (EXPLAIN — Not Actual Runtime)",
    nodes,
    rawText:
      typeof rawPlan === "string" ? rawPlan : JSON.stringify(rawPlan, null, 2),
    warnings,
  };
}

export const parsePostgresEstimatedPlan = parseEstimatedPlan;
