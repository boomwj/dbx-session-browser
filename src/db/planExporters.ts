import type { ExecutionPlanResult, PlanNode, SessionRow } from "../types/session";

export type PlanViewMode = "tree" | "xplan" | "diagram" | "raw";
export type PlanExportFormat = "xplan" | "markdown" | "json";
export type PlanExportExt = "txt" | "md" | "json";

export function formatPlanNodeOp(n: Pick<PlanNode, "operation" | "options">): string {
  return `${n.operation}${n.options ? ` ${n.options}` : ""}`;
}

function truncateWithEllipsis(s: string, max: number): string {
  if (s.length <= max) return s;
  return max > 1 ? `${s.slice(0, max - 1)}…` : s.slice(0, max);
}

function padRight(s: string, width: number): string {
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

function padLeft(s: string, width: number): string {
  return s.length >= width ? s : " ".repeat(width - s.length) + s;
}

export function formatPlanAsXplanText(plan: ExecutionPlanResult): string {
  if (!plan.nodes.length) {
    return plan.rawText || "(No execution plan available)";
  }

  const rows = plan.nodes.map((n) => ({
    id: n.id,
    op: `${"  ".repeat(n.depth)}${formatPlanNodeOp(n)}`,
    obj: n.objectName || "",
    rows: n.rows !== null && n.rows !== undefined ? String(n.rows) : "",
    bytes: n.bytes !== null && n.bytes !== undefined ? String(n.bytes) : "",
    cost: n.cost !== null && n.cost !== undefined ? String(n.cost) : "",
    extra: n.extra || "",
  }));

  const wId = Math.max(2, ...rows.map((r) => r.id.length));
  const wOp = Math.min(48, Math.max(9, ...rows.map((r) => r.op.length)));
  const wObj = Math.min(28, Math.max(4, ...rows.map((r) => r.obj.length)));
  const wRows = Math.max(4, ...rows.map((r) => r.rows.length));
  const wBytes = Math.max(5, ...rows.map((r) => r.bytes.length));
  const wCost = Math.max(4, ...rows.map((r) => r.cost.length));

  const header = `| ${padLeft("Id", wId)} | ${padRight("Operation", wOp)} | ${padRight("Name", wObj)} | ${padLeft("Rows", wRows)} | ${padLeft("Bytes", wBytes)} | ${padLeft("Cost", wCost)} |`;
  const sep = "-".repeat(header.length);

  const lines = [
    `Plan: ${plan.badgeLabel}`,
    sep,
    header,
    sep,
    ...rows.map(
      (r) =>
        `| ${padLeft(r.id, wId)} | ${padRight(truncateWithEllipsis(r.op, wOp), wOp)} | ${padRight(truncateWithEllipsis(r.obj, wObj), wObj)} | ${padLeft(r.rows, wRows)} | ${padLeft(r.bytes, wBytes)} | ${padLeft(r.cost, wCost)} |`,
    ),
    sep,
  ];

  const predicates = rows.filter((r) => r.extra);
  if (predicates.length) {
    lines.push("", "Predicate / Extra Information:");
    for (const p of predicates) {
      lines.push(`  ${p.id} - ${p.extra}`);
    }
  }

  if (plan.warnings.length) {
    lines.push("", `Warnings: ${plan.warnings.join(" | ")}`);
  }

  return lines.join("\n");
}

function escapeMdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatPlanAsMarkdown(plan: ExecutionPlanResult): string {
  const lines: string[] = [`### Execution Plan (${plan.badgeLabel})`, ""];
  if (!plan.nodes.length) {
    lines.push("```text", plan.rawText || "(No execution plan available)", "```");
    return lines.join("\n");
  }

  lines.push(
    "| ID | Operation | Object | Cost | Est. Rows | Bytes | Predicates / Extra |",
    "| ---: | --- | --- | ---: | ---: | ---: | --- |",
  );
  for (const n of plan.nodes) {
    const indent = n.depth > 0 ? `${"\u00A0".repeat(n.depth * 2)}↳ ` : "";
    const op = escapeMdCell(`${indent}${formatPlanNodeOp(n)}`);
    lines.push(
      `| ${escapeMdCell(n.id)} | ${op} | ${escapeMdCell(n.objectName || "-")} | ${n.cost ?? "-"} | ${n.rows ?? "-"} | ${n.bytes ?? "-"} | ${escapeMdCell(n.extra || "-")} |`,
    );
  }
  if (plan.warnings.length) {
    lines.push("", `> **Warnings:** ${plan.warnings.join(" | ")}`);
  }
  return lines.join("\n");
}

export function formatPlanAsJson(plan: ExecutionPlanResult): string {
  return JSON.stringify(
    {
      kind: plan.kind,
      badgeLabel: plan.badgeLabel,
      summary: plan.summary,
      warnings: plan.warnings,
      nodes: plan.nodes,
      rawText: plan.rawText,
    },
    null,
    2,
  );
}

export function getCopyTextForPlan(
  plan: ExecutionPlanResult,
  mode: PlanViewMode,
): string {
  if (mode === "raw") {
    return plan.rawText || "";
  }
  return formatPlanAsXplanText(plan);
}

export function formatPlanForExport(
  plan: ExecutionPlanResult,
  format: PlanExportFormat,
): { content: string; mimeType: string; ext: PlanExportExt } {
  if (format === "markdown") {
    return {
      content: formatPlanAsMarkdown(plan),
      mimeType: "text/markdown;charset=utf-8",
      ext: "md",
    };
  }
  if (format === "json") {
    return {
      content: formatPlanAsJson(plan),
      mimeType: "application/json;charset=utf-8",
      ext: "json",
    };
  }
  return {
    content: formatPlanAsXplanText(plan),
    mimeType: "text/plain;charset=utf-8",
    ext: "txt",
  };
}

export function buildPlanExportFilename(
  session: Pick<SessionRow, "engine" | "id">,
  ext: PlanExportExt,
): string {
  const safeId = String(session.id).replace(/[^A-Za-z0-9._-]/g, "_");
  return `plan-${session.engine}-${safeId}.${ext}`;
}
