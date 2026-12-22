import { describe, expect, test } from "bun:test";
import {
  buildPlanExportFilename,
  formatPlanAsJson,
  formatPlanAsMarkdown,
  formatPlanAsXplanText,
  formatPlanForExport,
  getCopyTextForPlan,
} from "../src/db/planExporters";
import type { ExecutionPlanResult } from "../src/types/session";

const samplePlan: ExecutionPlanResult = {
  kind: "runtime",
  badgeLabel: "Runtime Plan (V$SQL_PLAN)",
  nodes: [
    { id: "0", parentId: null, depth: 0, operation: "SELECT STATEMENT", cost: 12 },
    {
      id: "1",
      parentId: "0",
      depth: 1,
      operation: "TABLE ACCESS",
      options: "FULL",
      objectName: "HR.EMP",
      cost: 12,
      rows: 100,
      bytes: 4200,
      extra: "filter: DEPT_ID = 10",
    },
  ],
  rawText: '{"raw":true}',
  warnings: [],
};

describe("Execution plan exporters", () => {
  test("formats plan as Toad/DBMS_XPLAN ASCII table with predicates", () => {
    const txt = formatPlanAsXplanText(samplePlan);
    expect(txt).toContain("| Id | Operation");
    expect(txt).toContain("SELECT STATEMENT");
    expect(txt).toContain("TABLE ACCESS FULL");
    expect(txt).toContain("HR.EMP");
    expect(txt).toContain("Predicate / Extra Information:");
    expect(txt).toContain("1 - filter: DEPT_ID = 10");
  });

  test("formats plan as Markdown table and escapes pipe characters", () => {
    const md = formatPlanAsMarkdown({
      ...samplePlan,
      nodes: [
        {
          id: "0",
          parentId: null,
          depth: 0,
          operation: "SEQ SCAN",
          extra: "a | b",
        },
      ],
    });
    expect(md).toContain("### Execution Plan");
    expect(md).toContain("| 0 | SEQ SCAN |");
    expect(md).toContain("a \\| b");
  });

  test("formats plan as JSON and chooses copy text by view mode", () => {
    const json = JSON.parse(formatPlanAsJson(samplePlan));
    expect(json.nodes).toHaveLength(2);
    expect(getCopyTextForPlan(samplePlan, "raw")).toBe('{"raw":true}');
    expect(getCopyTextForPlan(samplePlan, "tree")).toContain("| Id | Operation");
  });

  test("builds sanitized export filenames and format metadata", () => {
    expect(buildPlanExportFilename({ engine: "clickhouse", id: "abc:123/4" }, "md")).toBe(
      "plan-clickhouse-abc_123_4.md",
    );
    expect(formatPlanForExport(samplePlan, "json").ext).toBe("json");
    expect(formatPlanForExport(samplePlan, "markdown").ext).toBe("md");
    expect(formatPlanForExport(samplePlan, "xplan").ext).toBe("txt");
  });

  test("truncates long object names with ellipsis in XPLAN text", () => {
    const txt = formatPlanAsXplanText({
      ...samplePlan,
      nodes: [
        {
          id: "0",
          parentId: null,
          depth: 0,
          operation: "INDEX RANGE SCAN",
          objectName: "SALESDB.DBO.ORDER_LINES_IX_CUSTOMER_CREATED_AT",
        },
      ],
    });
    expect(txt).toContain("…");
  });
});
