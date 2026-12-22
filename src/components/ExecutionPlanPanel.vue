<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { copyToClipboard } from "../bridge/dbxBridge";
import {
  buildPlanExportFilename,
  formatPlanAsXplanText,
  formatPlanForExport,
  formatPlanNodeOp,
  getCopyTextForPlan,
  type PlanExportFormat,
  type PlanViewMode,
} from "../db/planExporters";
import type { ExecutionPlanResult, PlanNode, SessionRow } from "../types/session";

const props = defineProps<{
  planResult: ExecutionPlanResult | null;
  session: SessionRow;
  loading: boolean;
  viewMode: PlanViewMode;
}>();

const emit = defineEmits<{
  "update:viewMode": [mode: PlanViewMode];
  reload: [];
}>();

const collapsedIds = ref<Set<string>>(new Set());
const exportFormat = ref<PlanExportFormat>("xplan");
const actionFeedback = ref("");
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => props.planResult,
  () => {
    collapsedIds.value = new Set();
  },
);

function showFeedback(msg: string) {
  actionFeedback.value = msg;
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    actionFeedback.value = "";
  }, 3200);
}

onUnmounted(() => {
  if (feedbackTimer) clearTimeout(feedbackTimer);
});

const hasStructuredNodes = computed(() => Boolean(props.planResult?.nodes.length));

const nodeMap = computed(() => {
  const map = new Map<string, PlanNode>();
  for (const n of props.planResult?.nodes || []) {
    if (!map.has(n.id)) map.set(n.id, n);
  }
  return map;
});

const childParentSet = computed(() => {
  const parents = new Set<string>();
  for (const n of props.planResult?.nodes || []) {
    if (n.parentId && nodeMap.value.has(n.parentId)) parents.add(n.parentId);
  }
  return parents;
});

function hasCollapsedAncestor(node: PlanNode): boolean {
  let pid = node.parentId;
  const visited = new Set<string>();
  while (pid && !visited.has(pid)) {
    if (collapsedIds.value.has(pid)) return true;
    visited.add(pid);
    pid = nodeMap.value.get(pid)?.parentId ?? null;
  }
  return false;
}

const visibleTreeNodes = computed(() => {
  const nodes = props.planResult?.nodes || [];
  if (!collapsedIds.value.size) return nodes;
  return nodes.filter((n) => !hasCollapsedAncestor(n));
});

const maxCost = computed(() => {
  let max = 0;
  for (const n of props.planResult?.nodes || []) {
    if (typeof n.cost === "number" && n.cost > max) {
      max = n.cost;
    }
  }
  return max;
});

function costRatioPct(cost: number | null | undefined): number {
  if (typeof cost !== "number" || cost <= 0 || maxCost.value <= 0) return 0;
  return Math.min(100, Math.max(2, Math.round((cost / maxCost.value) * 100)));
}

function isHighCost(cost: number | null | undefined): boolean {
  return typeof cost === "number" && maxCost.value > 0 && cost / maxCost.value >= 0.7;
}

function toggleNode(id: string) {
  const next = new Set(collapsedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsedIds.value = next;
}

function expandAll() {
  collapsedIds.value = new Set();
}

function collapseAll() {
  collapsedIds.value = new Set(childParentSet.value);
}

const xplanText = computed(() =>
  props.planResult ? formatPlanAsXplanText(props.planResult) : "",
);

async function handleCopyPlan() {
  if (!props.planResult) return;
  const text = getCopyTextForPlan(props.planResult, props.viewMode);
  if (!text) return;
  try {
    await copyToClipboard(text);
    showFeedback("Copied plan to clipboard!");
  } catch {
    showFeedback("Clipboard copy failed in this context.");
  }
}

async function handleExportPlan() {
  if (!props.planResult) return;
  const { content, mimeType, ext } = formatPlanForExport(props.planResult, exportFormat.value);
  const filename = buildPlanExportFilename(props.session, ext);
  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showFeedback(`Triggered download (${filename}) — if blocked by DBX sandbox, use Copy Plan.`);
  } catch {
    try {
      await copyToClipboard(content);
      showFeedback("Download blocked by sandbox — copied export content to clipboard instead.");
    } catch {
      showFeedback("Download blocked and clipboard copy failed.");
    }
  }
}
</script>

<template>
  <div class="detail-panel">
    <div class="detail-actions" v-if="planResult">
      <span
        class="sb-badge"
        :class="planResult.kind === 'runtime' ? 'sb-badge--runtime' : 'sb-badge--estimated'"
      >
        {{ planResult.badgeLabel }}
      </span>

      <div class="plan-mode-group" role="group" aria-label="Execution Plan View Mode">
        <button
          v-for="m in [
            { id: 'tree', label: 'Tree Grid' },
            { id: 'xplan', label: 'XPLAN Text' },
            { id: 'diagram', label: 'Visual Diagram' },
            { id: 'raw', label: 'Raw Plan' },
          ] as const"
          :key="m.id"
          class="sb-btn plan-mode-btn"
          :class="{ 'sb-btn--primary': viewMode === m.id }"
          :aria-pressed="viewMode === m.id"
          @click="emit('update:viewMode', m.id)"
        >
          {{ m.label }}
        </button>
      </div>

      <template v-if="viewMode === 'tree' && childParentSet.size > 0">
        <button class="sb-btn" @click="expandAll">Expand All</button>
        <button class="sb-btn" @click="collapseAll">Collapse All</button>
      </template>

      <button class="sb-btn" @click="handleCopyPlan">Copy Plan</button>

      <div class="plan-export-group">
        <select v-model="exportFormat" class="sb-select" aria-label="Export format" title="Export format">
          <option value="xplan">XPLAN (.txt)</option>
          <option value="markdown">Markdown (.md)</option>
          <option value="json">JSON (.json)</option>
        </select>
        <button class="sb-btn" @click="handleExportPlan">Export</button>
      </div>

      <button class="sb-btn" :disabled="loading" @click="emit('reload')">Reload</button>

      <span v-if="actionFeedback" class="plan-feedback">{{ actionFeedback }}</span>
    </div>

    <div v-if="planResult?.warnings.length" class="banner banner--warn">
      {{ planResult.warnings.join(" | ") }}
    </div>

    <!-- Mode 1: Toad-style Collapsible Tree Grid -->
    <template v-if="planResult && viewMode === 'tree' && hasStructuredNodes">
      <table class="detail-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>Operation</th>
            <th>Object</th>
            <th>Cost</th>
            <th>Est. Rows</th>
            <th>Predicates / Extra</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(n, idx) in visibleTreeNodes"
            :key="`${idx}:${n.id}`"
            :class="{ 'plan-row--hot': isHighCost(n.cost) }"
          >
            <td class="mono">{{ n.id }}</td>
            <td class="mono">
              <span class="plan-op-cell" :style="{ paddingLeft: `${n.depth * 14}px` }">
                <button
                  v-if="childParentSet.has(n.id)"
                  type="button"
                  class="tree-toggle"
                  :aria-expanded="!collapsedIds.has(n.id)"
                  :title="collapsedIds.has(n.id) ? 'Expand' : 'Collapse'"
                  @click="toggleNode(n.id)"
                >
                  {{ collapsedIds.has(n.id) ? "▸" : "▾" }}
                </button>
                <span v-else class="tree-leaf-dot">•</span>
                <span>{{ formatPlanNodeOp(n) }}</span>
              </span>
            </td>
            <td class="mono">{{ n.objectName || "-" }}</td>
            <td class="mono">
              <div class="cost-cell">
                <span>{{ n.cost ?? "-" }}</span>
                <div v-if="typeof n.cost === 'number' && maxCost > 0" class="cost-bar-track">
                  <div
                    class="cost-bar-fill"
                    :class="{ 'cost-bar-fill--hot': isHighCost(n.cost) }"
                    :style="{ width: `${costRatioPct(n.cost)}%` }"
                  />
                </div>
              </div>
            </td>
            <td class="mono">{{ n.rows ?? "-" }}</td>
            <td class="mono muted">{{ n.extra || "-" }}</td>
          </tr>
        </tbody>
      </table>
    </template>

    <!-- Mode 2: Classic DBMS_XPLAN Text Table -->
    <pre v-else-if="planResult && viewMode === 'xplan'" class="code-view mono">{{ xplanText }}</pre>

    <!-- Mode 3: Visual Flow / Tree Diagram -->
    <div v-else-if="planResult && viewMode === 'diagram' && hasStructuredNodes" class="diagram-wrap">
      <div
        v-for="(n, idx) in planResult.nodes"
        :key="`${idx}:${n.id}`"
        class="diagram-row"
        :style="{ marginLeft: `${n.depth * 22}px` }"
      >
        <span v-if="n.depth > 0" class="diagram-connector" aria-hidden="true">└─</span>
        <div class="diagram-card" :class="{ 'diagram-card--hot': isHighCost(n.cost) }">
          <div class="diagram-card-head">
            <span class="mono diagram-id">#{{ n.id }}</span>
            <strong class="mono">{{ formatPlanNodeOp(n) }}</strong>
            <span v-if="n.objectName" class="mono diagram-obj">{{ n.objectName }}</span>
          </div>
          <div class="diagram-card-meta mono">
            <span v-if="n.cost !== null && n.cost !== undefined">Cost: {{ n.cost }}</span>
            <span v-if="n.rows !== null && n.rows !== undefined">Rows: {{ n.rows }}</span>
            <span v-if="n.bytes !== null && n.bytes !== undefined">Bytes: {{ n.bytes }}</span>
            <span v-if="n.extra" class="muted">{{ n.extra }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- Mode 4: Raw Plan (or fallback when no structured nodes exist) -->
    <pre v-else class="code-view mono">{{ loading ? "Loading plan..." : (planResult?.rawText || "(No execution plan available)") }}</pre>
  </div>
</template>

<style scoped>
.plan-mode-group {
  display: inline-flex;
  border-radius: 5px;
  overflow: hidden;
  border: 1px solid var(--sb-border);
}
.plan-mode-btn {
  border: none;
  border-radius: 0;
  border-right: 1px solid var(--sb-border);
}
.plan-mode-btn:last-child {
  border-right: none;
}
.plan-export-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.plan-feedback {
  color: var(--sb-ok);
  font-weight: 500;
}
.plan-op-cell {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.tree-toggle {
  background: transparent;
  border: 1px solid var(--sb-border);
  color: var(--sb-text);
  border-radius: 3px;
  width: 16px;
  height: 16px;
  line-height: 12px;
  padding: 0;
  cursor: pointer;
  font-size: 10px;
}
.tree-leaf-dot {
  display: inline-block;
  width: 16px;
  text-align: center;
  color: var(--sb-text-muted);
}
.cost-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 58px;
}
.cost-bar-track {
  height: 4px;
  background: var(--sb-border);
  border-radius: 2px;
  overflow: hidden;
}
.cost-bar-fill {
  height: 100%;
  background: var(--sb-accent);
}
.cost-bar-fill--hot {
  background: var(--sb-warn);
}
.plan-row--hot td {
  background: rgba(217, 119, 6, 0.08);
}
.diagram-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 2px;
  overflow: auto;
}
.diagram-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.diagram-connector {
  color: var(--sb-text-muted);
  font-family: monospace;
  user-select: none;
}
.diagram-card {
  border: 1px solid var(--sb-border);
  border-left: 3px solid var(--sb-accent);
  border-radius: 6px;
  background: var(--sb-bg-elevated);
  padding: 6px 10px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 240px;
}
.diagram-card--hot {
  border-left-color: var(--sb-warn);
  background: rgba(217, 119, 6, 0.08);
}
.diagram-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.diagram-id {
  color: var(--sb-text-muted);
  font-size: 11px;
}
.diagram-obj {
  color: var(--sb-accent);
}
.diagram-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11.5px;
}
</style>
