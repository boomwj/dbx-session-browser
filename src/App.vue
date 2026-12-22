<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import {
  copyToClipboard,
  getBridge,
  normalizeEngine,
  type DbxConnectionSummary,
} from "./bridge/dbxBridge";
import {
  connectionEngine,
  filterAndSortConnections,
  getActiveDbTypeOptions,
  pickConnectionAfterFilterChange,
  resolveContextSelection,
  type DbTypeFilter,
} from "./bridge/connectionFilter";
import ExecutionPlanPanel from "./components/ExecutionPlanPanel.vue";
import KillModal from "./components/KillModal.vue";
import SidecarTargetPanel from "./components/SidecarTargetPanel.vue";
import {
  formatCellValue,
  getAvailableColumns,
  getDefaultVisibleColumnKeys,
  moveColumn,
  nudgeColumn,
  resolveOrderedColumns,
  resolveVisibleColumnKeys,
  type DetailDockMode,
} from "./db/columns";
import { type PlanViewMode } from "./db/planExporters";
import { formatSessionSql } from "./db/sqlFormatter";
import { highlightSqlTokens } from "./db/sqlHighlighter";
import {
  fetchExecutionPlan,
  fetchSessionFullSql,
  fetchSessionLocks,
  fetchSessions,
  fetchSessionWaits,
  probeConnection,
} from "./db/drivers";
import type {
  ConnectionProbe,
  DbEngine,
  DetailTabId,
  ExecutionPlanResult,
  LockItem,
  PluginVariant,
  QuickFilterPreset,
  SessionRow,
  WaitStatItem,
} from "./types/session";

const variant: PluginVariant =
  typeof __PLUGIN_VARIANT__ !== "undefined" ? __PLUGIN_VARIANT__ : "universal";

const connections = ref<DbxConnectionSummary[]>([]);
const dbTypeFilter = ref<DbTypeFilter>("all");
const selectedConnectionId = ref<string>("");
const probe = ref<ConnectionProbe | null>(null);
const sessions = ref<SessionRow[]>([]);
const truncated = ref(false);
const lastElapsedMs = ref<number | null>(null);
const lastUpdatedAt = ref<string>("");

const loadingSessions = ref(false);
const errorMsg = ref("");
const consentRequired = ref(false);

// Controls
const autoRefreshSec = ref<number>(0);
const maxRows = ref<number>(1000);
const quickFilter = ref<QuickFilterPreset>("all");
const hideBackground = ref<boolean>(true);
const searchText = ref<string>("");
const freezeDetail = ref<boolean>(false);

// Sorting
type SortKey =
  | "statusCategory"
  | "id"
  | "username"
  | "program"
  | "clientHost"
  | "database"
  | "waitEvent"
  | "blockingBy"
  | "elapsedSeconds";
const sortKey = ref<SortKey>("statusCategory");
const sortAsc = ref<boolean>(true);

// Selection & batch
const selectedRowKey = ref<string>("");
const checkedRowKeys = ref<Set<string>>(new Set());
const pinnedSnapshot = ref<SessionRow | null>(null);

// Detail pane
const activeTab = ref<DetailTabId>("sql");
const detailLoading = ref(false);
const detailError = ref("");
const fullSql = ref("");
const formatSqlEnabled = ref(false);
const planResult = ref<ExecutionPlanResult | null>(null);
const planViewMode = ref<PlanViewMode>("tree");
const locks = ref<LockItem[]>([]);
const waits = ref<WaitStatItem[]>([]);
const sqlCopied = ref(false);

// Split pane & Visible columns
const detailMode = ref<DetailDockMode>("bottom");
const splitPct = ref(56);
const splitRootRef = ref<HTMLElement | null>(null);
const columnsMenuOpen = ref(false);
const visibleColumnKeys = ref<string[]>([]);
const columnOrderKeys = ref<string[]>([]);
const draggedColKey = ref<string>("");
const dragOverColKey = ref<string>("");
const dragGhost = ref<{ label: string; x: number; y: number } | null>(null);
let pendingColDrag: { key: string; label: string; startX: number; startY: number } | null = null;
let suppressNextHeaderClick = false;
let draggingSplit = false;

// Kill & Sidecar setup modals
const killModalOpen = ref(false);
const killTargets = ref<SessionRow[]>([]);
const directTcpModalOpen = ref(false);
const hasSavedSidecarDefault = ref(false);

let refreshTimer: number | null = null;
let removeContextListener: (() => void) | undefined;

const selectedConnection = computed(() =>
  connections.value.find((c) => c.id === selectedConnectionId.value) || null,
);

const selectedEngine = computed<DbEngine | null>(() =>
  selectedConnection.value ? connectionEngine(selectedConnection.value) : null,
);

const activeDbTypeOptions = computed(() => getActiveDbTypeOptions(connections.value));

const visibleConnections = computed(() =>
  filterAndSortConnections(connections.value, dbTypeFilter.value),
);

const dropdownConnections = computed(() => {
  const list = visibleConnections.value;
  const sel = selectedConnection.value;
  if (sel && !list.some((c) => c.id === sel.id) && !connectionEngine(sel)) {
    return [sel, ...list];
  }
  return list;
});

const availableColumns = computed(() =>
  resolveOrderedColumns(selectedEngine.value, probe.value, columnOrderKeys.value),
);

const visibleColumns = computed(() => {
  const keySet = new Set(
    resolveVisibleColumnKeys(selectedEngine.value, probe.value, visibleColumnKeys.value),
  );
  return availableColumns.value.filter((c) => c.locked || keySet.has(c.key));
});

const masterPaneStyle = computed(() => {
  if (detailMode.value === "hidden") return { flex: "1 1 100%" };
  if (detailMode.value === "right") return { width: `${splitPct.value}%` };
  return { height: `${splitPct.value}%` };
});

async function loadColumnPrefs(engine: DbEngine | null) {
  if (!engine) {
    visibleColumnKeys.value = getDefaultVisibleColumnKeys(null, null);
    columnOrderKeys.value = [];
    return;
  }
  const bridge = getBridge();
  if (!bridge) {
    visibleColumnKeys.value = getDefaultVisibleColumnKeys(engine, probe.value);
    columnOrderKeys.value = [];
    return;
  }
  try {
    const saved = (await bridge.storage.get(`visibleCols:${engine}`)) as
      | string[]
      | { visible?: string[]; order?: string[] }
      | null
      | undefined;
    if (Array.isArray(saved)) {
      visibleColumnKeys.value = resolveVisibleColumnKeys(engine, probe.value, saved);
      columnOrderKeys.value = [];
    } else if (saved && typeof saved === "object") {
      visibleColumnKeys.value = resolveVisibleColumnKeys(engine, probe.value, saved.visible);
      columnOrderKeys.value = Array.isArray(saved.order) ? saved.order : [];
    } else {
      visibleColumnKeys.value = getDefaultVisibleColumnKeys(engine, probe.value);
      columnOrderKeys.value = [];
    }
  } catch {
    visibleColumnKeys.value = getDefaultVisibleColumnKeys(engine, probe.value);
    columnOrderKeys.value = [];
  }
}

async function persistColumnPrefs() {
  const engine = selectedEngine.value;
  const bridge = getBridge();
  if (!engine || !bridge) return;
  try {
    await bridge.storage.set(`visibleCols:${engine}`, {
      visible: [...visibleColumnKeys.value],
      order: [...columnOrderKeys.value],
    });
  } catch {
    // Non-fatal
  }
}

function toggleColumnVisibility(key: string) {
  const col = availableColumns.value.find((c) => c.key === key);
  if (!col || col.locked) return;
  const current = new Set(visibleColumns.value.map((c) => c.key));
  if (current.has(key)) current.delete(key);
  else current.add(key);
  visibleColumnKeys.value = availableColumns.value
    .filter((c) => c.locked || current.has(c.key))
    .map((c) => c.key);
  void persistColumnPrefs();
}

function moveColumnOrder(fromKey: string, toKey: string) {
  const currentOrder = availableColumns.value.map((c) => c.key);
  const next = moveColumn(currentOrder, fromKey, toKey);
  columnOrderKeys.value = next;
  void persistColumnPrefs();
}

function nudgeColumnOrder(key: string, delta: -1 | 1) {
  const currentOrder = availableColumns.value.map((c) => c.key);
  const next = nudgeColumn(currentOrder, key, delta);
  columnOrderKeys.value = next;
  void persistColumnPrefs();
}

function onColMouseDown(key: string, label: string, e: MouseEvent) {
  if (e.button !== 0) return;
  pendingColDrag = { key, label, startX: e.clientX, startY: e.clientY };
}

function onColHeaderClick(col: { key: string; sortable?: boolean }) {
  if (suppressNextHeaderClick) {
    suppressNextHeaderClick = false;
    return;
  }
  if (col.sortable) {
    toggleSort(col.key as SortKey);
  }
}

function resetVisibleColumns() {
  columnOrderKeys.value = getAvailableColumns(selectedEngine.value, probe.value).map((c) => c.key);
  visibleColumnKeys.value = getDefaultVisibleColumnKeys(selectedEngine.value, probe.value);
  void persistColumnPrefs();
}

async function loadLayoutPrefs() {
  const bridge = getBridge();
  if (!bridge) return;
  try {
    const saved = (await bridge.storage.get("layoutPrefs")) as
      | { detailMode?: DetailDockMode; splitPct?: number; planViewMode?: PlanViewMode }
      | null
      | undefined;
    if (saved && typeof saved === "object") {
      if (saved.detailMode === "bottom" || saved.detailMode === "right" || saved.detailMode === "hidden") {
        detailMode.value = saved.detailMode;
      }
      if (typeof saved.splitPct === "number" && saved.splitPct >= 25 && saved.splitPct <= 78) {
        splitPct.value = saved.splitPct;
      }
      if (
        saved.planViewMode === "tree" ||
        saved.planViewMode === "xplan" ||
        saved.planViewMode === "diagram" ||
        saved.planViewMode === "raw"
      ) {
        planViewMode.value = saved.planViewMode;
      }
    }
  } catch {
    // Non-fatal
  }
}

async function persistLayoutPrefs() {
  const bridge = getBridge();
  if (!bridge) return;
  try {
    await bridge.storage.set("layoutPrefs", {
      detailMode: detailMode.value,
      splitPct: Math.round(splitPct.value),
      planViewMode: planViewMode.value,
    });
  } catch {
    // Non-fatal
  }
}

function setDetailMode(mode: DetailDockMode) {
  detailMode.value = mode;
  void persistLayoutPrefs();
  if (mode !== "hidden" && activeSession.value) {
    void loadActiveDetailTab();
  }
}

watch(
  selectedEngine,
  (eng) => {
    void loadColumnPrefs(eng);
  },
  { immediate: true },
);

const activeSession = computed<SessionRow | null>(() => {
  if (freezeDetail.value && pinnedSnapshot.value) {
    return pinnedSnapshot.value;
  }
  return sessions.value.find((s) => s.rowKey === selectedRowKey.value) || pinnedSnapshot.value;
});

const statusRank: Record<string, number> = {
  blocked: 0,
  blocking: 1,
  killed: 2,
  active: 3,
  idle_in_tx: 4,
  idle: 5,
  background: 6,
};

function compareSessionIds(a: number | string, b: number | string): number {
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

const filteredSessions = computed(() => {
  const q = searchText.value.trim().toLowerCase();
  const list = sessions.value.filter((s) => {
    if (hideBackground.value && s.isBackground) return false;
    if (quickFilter.value === "active") {
      if (s.statusCategory !== "active" && s.statusCategory !== "blocked" && s.statusCategory !== "blocking") {
        return false;
      }
    } else if (quickFilter.value === "blocked") {
      if (s.statusCategory !== "blocked" && !s.isBlocker) return false;
    } else if (quickFilter.value === "long_running") {
      if ((s.elapsedSeconds ?? 0) < 5) return false;
    }
    if (q) {
      const hay = [
        String(s.id),
        s.username,
        s.program,
        s.clientHost,
        s.database,
        s.waitType,
        s.waitEvent,
        s.sqlPreview,
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const dir = sortAsc.value ? 1 : -1;
  return [...list].sort((a, b) => {
    if (sortKey.value === "statusCategory") {
      const ra = statusRank[a.statusCategory] ?? 9;
      const rb = statusRank[b.statusCategory] ?? 9;
      if (ra !== rb) return (ra - rb) * dir;
      return compareSessionIds(a.id, b.id) * dir;
    }
    if (sortKey.value === "id") {
      return compareSessionIds(a.id, b.id) * dir;
    }
    if (sortKey.value === "elapsedSeconds") {
      const va = a.elapsedSeconds ?? -1;
      const vb = b.elapsedSeconds ?? -1;
      return (va - vb) * dir;
    }
    const sa = String(a[sortKey.value] ?? "").toLowerCase();
    const sb = String(b[sortKey.value] ?? "").toLowerCase();
    return sa.localeCompare(sb) * dir;
  });
});

const summaryCounts = computed(() => {
  let active = 0;
  let blocked = 0;
  let idleInTx = 0;
  for (const s of sessions.value) {
    if (s.statusCategory === "active") active++;
    if (s.statusCategory === "blocked") blocked++;
    if (s.statusCategory === "idle_in_tx") idleInTx++;
  }
  return { total: sessions.value.length, active, blocked, idleInTx };
});

function toggleSort(key: SortKey) {
  if (sortKey.value === key) {
    sortAsc.value = !sortAsc.value;
  } else {
    sortKey.value = key;
    sortAsc.value = key !== "elapsedSeconds";
  }
}

async function loadConnections(preferredId?: string) {
  const bridge = getBridge();
  if (!bridge) {
    errorMsg.value = "Running outside DBX Desktop bridge. Install and open this plugin inside DBX.";
    return;
  }
  try {
    const list = await bridge.getConnections();
    connections.value = list;
    if (preferredId && list.some((c) => c.id === preferredId)) {
      const resolved = resolveContextSelection(list, preferredId);
      dbTypeFilter.value = resolved.dbTypeFilter;
      selectedConnectionId.value = resolved.connectionId;
      return;
    }
    if (
      dbTypeFilter.value !== "all" &&
      !activeDbTypeOptions.value.some((o) => o.value === dbTypeFilter.value)
    ) {
      dbTypeFilter.value = "all";
    }
    const filtered = filterAndSortConnections(list, dbTypeFilter.value);
    selectedConnectionId.value = pickConnectionAfterFilterChange(
      filtered,
      selectedConnectionId.value,
    );
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  }
}

async function handleManualRefresh() {
  await loadConnections();
  if (selectedConnection.value) {
    await refreshAll(false);
  }
}

let refreshSeq = 0;
let detailSeq = 0;

async function refreshAll(resetProbe = false) {
  if (loadingSessions.value && !resetProbe) return;
  const conn = selectedConnection.value;
  const engine = selectedEngine.value;
  if (!conn) return;
  if (!engine) {
    sessions.value = [];
    errorMsg.value = `Connection "${conn.name}" uses "${conn.dbType}" — Session Browser supports PostgreSQL, Oracle, SQL Server, MySQL/MariaDB/TiDB, and ClickHouse.`;
    return;
  }
  if (!conn.connected && !conn.isConnected) {
    // Re-check connections in case user connected recently
    const bridge = getBridge();
    if (bridge) {
      try {
        const fresh = await bridge.getConnections();
        connections.value = fresh;
      } catch {
        // ignore
      }
    }
  }

  const seq = ++refreshSeq;
  const targetConnId = conn.id;
  loadingSessions.value = true;
  errorMsg.value = "";
  consentRequired.value = false;

  try {
    let currentProbe = probe.value;
    if (resetProbe || !currentProbe) {
      currentProbe = await probeConnection(conn, engine);
      if (seq !== refreshSeq || selectedConnectionId.value !== targetConnId) return;
      probe.value = currentProbe;
    }
    const res = await fetchSessions(conn, engine, maxRows.value, currentProbe);
    if (seq !== refreshSeq || selectedConnectionId.value !== targetConnId) return;
    probe.value = res.probe;
    sessions.value = res.rows;
    truncated.value = res.truncated;
    lastElapsedMs.value = res.elapsedMs;
    lastUpdatedAt.value = new Date().toLocaleTimeString();

    if (selectedRowKey.value) {
      const match = res.rows.find((r) => r.rowKey === selectedRowKey.value);
      if (match && !freezeDetail.value) {
        pinnedSnapshot.value = match;
      }
    } else if (res.rows.length > 0) {
      const firstVisible = filteredSessions.value[0] || res.rows[0]!;
      selectSession(firstVisible);
    }

    if (!freezeDetail.value && activeSession.value) {
      void loadActiveDetailTab();
    }
  } catch (err) {
    if (seq !== refreshSeq || selectedConnectionId.value !== targetConnId) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("PLUGIN_DATA_ACCESS_NOT_GRANTED")) {
      consentRequired.value = true;
      errorMsg.value =
        "Read-only query access has not been granted for this connection yet. Click 'Retry / Grant Access' to approve DBX consent.";
    } else if (/not open|disconnected/i.test(msg)) {
      errorMsg.value = `Connection "${conn.name}" is not open in DBX. Connect it in the DBX sidebar first, then click Refresh.`;
    } else {
      errorMsg.value = msg;
    }
  } finally {
    if (seq === refreshSeq) {
      loadingSessions.value = false;
    }
  }
}

function selectSession(row: SessionRow) {
  if (selectedRowKey.value !== row.rowKey) {
    fullSql.value = "";
    planResult.value = null;
    locks.value = [];
    waits.value = [];
    detailError.value = "";
  }
  selectedRowKey.value = row.rowKey;
  pinnedSnapshot.value = row;
  if (!freezeDetail.value) {
    void loadActiveDetailTab();
  }
}

async function loadActiveDetailTab() {
  if (detailMode.value === "hidden") return;
  const conn = selectedConnection.value;
  const sess = activeSession.value;
  const currentProbe = probe.value;
  if (!conn || !sess || !currentProbe) return;

  const seq = ++detailSeq;
  detailLoading.value = true;
  detailError.value = "";
  const tab = activeTab.value;

  try {
    if (tab === "sql") {
      const sql = await fetchSessionFullSql(conn, sess);
      if (seq !== detailSeq) return;
      fullSql.value = sql;
    } else if (tab === "plan") {
      const sqlForPlan = fullSql.value || (await fetchSessionFullSql(conn, sess));
      if (seq !== detailSeq) return;
      fullSql.value = sqlForPlan;
      const plan = await fetchExecutionPlan(conn, sess, sqlForPlan, currentProbe);
      if (seq !== detailSeq) return;
      planResult.value = plan;
    } else if (tab === "locks") {
      const lockRows = await fetchSessionLocks(conn, sess, currentProbe);
      if (seq !== detailSeq) return;
      locks.value = lockRows;
    } else if (tab === "waits") {
      const waitRows = await fetchSessionWaits(conn, sess, currentProbe);
      if (seq !== detailSeq) return;
      waits.value = waitRows;
    }
  } catch (err) {
    if (seq !== detailSeq) return;
    detailError.value = err instanceof Error ? err.message : String(err);
  } finally {
    if (seq === detailSeq) {
      detailLoading.value = false;
    }
  }
}

watch(activeTab, () => {
  if (activeSession.value) {
    void loadActiveDetailTab();
  }
});

watch(dbTypeFilter, () => {
  const nextId = pickConnectionAfterFilterChange(
    visibleConnections.value,
    selectedConnectionId.value,
  );
  if (nextId !== selectedConnectionId.value) {
    selectedConnectionId.value = nextId;
  }
  if (!nextId) {
    errorMsg.value = "";
  }
});

async function checkSavedSidecarDefault(connId: string) {
  hasSavedSidecarDefault.value = false;
  if (variant !== "sidecar" || !connId) return;
  const bridge = getBridge();
  if (!bridge) return;
  try {
    const saved = (await bridge.storage.get(`sidecarTarget:${connId}`)) as
      | { host?: string }
      | null
      | undefined;
    hasSavedSidecarDefault.value = Boolean(saved?.host);
  } catch {
    hasSavedSidecarDefault.value = false;
  }
}

watch(selectedConnectionId, (newId, oldId) => {
  if (newId === oldId) return;
  probe.value = null;
  sessions.value = [];
  selectedRowKey.value = "";
  pinnedSnapshot.value = null;
  checkedRowKeys.value = new Set();
  fullSql.value = "";
  planResult.value = null;
  locks.value = [];
  waits.value = [];
  errorMsg.value = "";
  void checkSavedSidecarDefault(newId);
  if (newId) {
    void refreshAll(true);
  }
});

watch(autoRefreshSec, (sec) => {
  if (refreshTimer !== null) {
    window.clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (sec > 0) {
    refreshTimer = window.setInterval(() => {
      void refreshAll(false);
    }, sec * 1000);
  }
});

function toggleChecked(rowKey: string) {
  const next = new Set(checkedRowKeys.value);
  if (next.has(rowKey)) next.delete(rowKey);
  else next.add(rowKey);
  checkedRowKeys.value = next;
}

function openKillForSelection() {
  const checked = sessions.value.filter((s) => checkedRowKeys.value.has(s.rowKey));
  if (checked.length > 0) {
    killTargets.value = checked;
  } else if (activeSession.value) {
    killTargets.value = [activeSession.value];
  } else {
    return;
  }
  killModalOpen.value = true;
}

const rawCurrentSql = computed(
  () => fullSql.value || activeSession.value?.sqlPreview || "",
);

const displayedSqlResult = computed(() => {
  const raw = rawCurrentSql.value;
  if (!raw) return { text: "", formatted: false };
  if (!formatSqlEnabled.value) return { text: raw, formatted: false };
  return formatSessionSql(raw, activeSession.value?.engine ?? selectedEngine.value);
});

const highlightedSqlTokens = computed(() =>
  highlightSqlTokens(
    displayedSqlResult.value.text,
    activeSession.value?.engine ?? selectedEngine.value,
  ),
);

function handlePlanViewModeChange(mode: PlanViewMode) {
  planViewMode.value = mode;
  void persistLayoutPrefs();
}

async function copyFullSql() {
  const text = displayedSqlResult.value.text;
  if (!text) return;
  await copyToClipboard(text);
  sqlCopied.value = true;
  setTimeout(() => (sqlCopied.value = false), 2000);
}

function formatDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return "-";
  if (sec < 1) return `${Math.round(sec * 1000)}ms`;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function onSplitMouseDown() {
  draggingSplit = true;
}

function onMouseMove(e: MouseEvent) {
  if (pendingColDrag) {
    const dist = Math.hypot(e.clientX - pendingColDrag.startX, e.clientY - pendingColDrag.startY);
    if (!draggedColKey.value && dist >= 5) {
      draggedColKey.value = pendingColDrag.key;
      suppressNextHeaderClick = true;
    }
    if (draggedColKey.value) {
      dragGhost.value = {
        label: pendingColDrag.label,
        x: e.clientX + 12,
        y: e.clientY + 12,
      };
      const headers = document.querySelectorAll<HTMLElement>("th[data-col-key]");
      let hovered = "";
      for (const th of headers) {
        const rect = th.getBoundingClientRect();
        if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top - 24 && e.clientY <= rect.bottom + 48) {
          const key = th.dataset.colKey || "";
          if (key && key !== draggedColKey.value) {
            hovered = key;
          }
          break;
        }
      }
      dragOverColKey.value = hovered;
    }
    return;
  }

  if (!draggingSplit) return;
  const rect = splitRootRef.value?.getBoundingClientRect();
  if (!rect) return;
  const pct =
    detailMode.value === "right"
      ? ((e.clientX - rect.left) / rect.width) * 100
      : ((e.clientY - rect.top) / rect.height) * 100;
  splitPct.value = Math.min(78, Math.max(25, pct));
}

function onMouseUp() {
  if (pendingColDrag) {
    if (draggedColKey.value && dragOverColKey.value && draggedColKey.value !== dragOverColKey.value) {
      moveColumnOrder(draggedColKey.value, dragOverColKey.value);
    }
    pendingColDrag = null;
    draggedColKey.value = "";
    dragOverColKey.value = "";
    dragGhost.value = null;
    if (suppressNextHeaderClick) {
      window.setTimeout(() => {
        suppressNextHeaderClick = false;
      }, 0);
    }
    return;
  }

  if (draggingSplit) {
    draggingSplit = false;
    void persistLayoutPrefs();
  }
}

function onWindowClick(e: MouseEvent) {
  if (!columnsMenuOpen.value) return;
  const target = e.target as HTMLElement | null;
  if (!target?.closest(".columns-menu-wrap")) {
    columnsMenuOpen.value = false;
  }
}

onMounted(async () => {
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", onMouseUp);
  window.addEventListener("click", onWindowClick);

  const bridge = getBridge();
  if (!bridge) {
    errorMsg.value = "DBX Plugin Bridge unavailable (open this extension inside DBX Desktop).";
    return;
  }
  const initCtx = await bridge.ready;
  await loadLayoutPrefs();
  const initialConnId = initCtx?.connectionId || initCtx?.id;
  await loadConnections(initialConnId);
  if (selectedConnectionId.value) {
    await refreshAll(true);
  }
  if (bridge.onContext) {
    removeContextListener = bridge.onContext((ctx) => {
      const targetId = ctx?.connectionId || ctx?.id;
      if (targetId && targetId !== selectedConnectionId.value) {
        void loadConnections(targetId);
      }
    });
  }
});

onUnmounted(() => {
  window.removeEventListener("mousemove", onMouseMove);
  window.removeEventListener("mouseup", onMouseUp);
  window.removeEventListener("click", onWindowClick);
  if (refreshTimer !== null) window.clearInterval(refreshTimer);
  removeContextListener?.();
});
</script>

<template>
  <div class="shell">
    <!-- Top Toolbar -->
    <header class="toolbar">
      <div class="toolbar-row">
        <div class="group">
          <label class="muted">DB Type</label>
          <select v-model="dbTypeFilter" class="sb-select dbtype-select" title="Filter connections by DB Type">
            <option v-for="opt in activeDbTypeOptions" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
          <label class="muted">Connection</label>
          <select v-model="selectedConnectionId" class="sb-select conn-select">
            <option v-if="!dropdownConnections.length" value="">No connected databases</option>
            <option v-for="c in dropdownConnections" :key="c.id" :value="c.id">
              {{ c.name }} ({{ c.dbType }})
            </option>
          </select>
          <button class="sb-btn sb-btn--primary" :disabled="loadingSessions" @click="handleManualRefresh">
            {{ loadingSessions ? "Refreshing..." : "Refresh" }}
          </button>
          <select v-model.number="autoRefreshSec" class="sb-select" title="Auto-refresh interval">
            <option :value="0">Auto: Off</option>
            <option :value="2">Auto: 2s</option>
            <option :value="5">Auto: 5s</option>
            <option :value="10">Auto: 10s</option>
            <option :value="30">Auto: 30s</option>
          </select>
          <select v-model.number="maxRows" class="sb-select" title="Max rows (up to 5,000)" @change="refreshAll(false)">
            <option :value="500">Rows: 500</option>
            <option :value="1000">Rows: 1,000</option>
            <option :value="2500">Rows: 2,500</option>
            <option :value="5000">Rows: 5,000</option>
          </select>
        </div>

        <div class="group">
          <button
            v-if="variant === 'sidecar' && selectedConnection && selectedEngine"
            class="sb-btn"
            title="Configure, save, and test Direct TCP default connection for Sidecar"
            @click="directTcpModalOpen = true"
          >
            Direct TCP Setup
            <span v-if="hasSavedSidecarDefault" class="sb-badge sb-badge--active">Saved</span>
          </button>
          <button
            class="sb-btn sb-btn--danger"
            :disabled="!activeSession && checkedRowKeys.size === 0"
            @click="openKillForSelection"
          >
            {{ checkedRowKeys.size > 0 ? `Kill / Cancel (${checkedRowKeys.size})` : "Kill / Cancel" }}
          </button>
          <span class="sb-badge sb-badge--idle">
            {{ variant === "sidecar" ? "Sidecar Mode" : "Universal Mode" }}
          </span>
        </div>
      </div>

      <div class="toolbar-row toolbar-row--filters">
        <div class="group">
          <button
            v-for="preset in [
              { id: 'all', label: `All (${summaryCounts.total})` },
              { id: 'active', label: `Active (${summaryCounts.active})` },
              { id: 'blocked', label: `Blocked (${summaryCounts.blocked})` },
              { id: 'long_running', label: 'Long > 5s' },
            ]"
            :key="preset.id"
            class="sb-btn"
            :class="{ 'sb-btn--primary': quickFilter === preset.id }"
            @click="quickFilter = preset.id as QuickFilterPreset"
          >
            {{ preset.label }}
          </button>

          <label class="toggle-chip">
            <input v-model="hideBackground" type="checkbox" />
            <span>Hide System/BG</span>
          </label>

          <label class="toggle-chip" title="Keep current detail pane frozen while grid refreshes">
            <input v-model="freezeDetail" type="checkbox" />
            <span>Freeze Detail</span>
          </label>

          <div class="columns-menu-wrap">
            <button
              type="button"
              class="sb-btn"
              title="Choose visible columns"
              @click.stop="columnsMenuOpen = !columnsMenuOpen"
            >
              Columns ({{ visibleColumns.length }}/{{ availableColumns.length }})
            </button>
            <div v-if="columnsMenuOpen" class="columns-popover" @click.stop>
              <div class="columns-popover-header">
                <strong>Visible Columns</strong>
                <button type="button" class="sb-btn" @click="resetVisibleColumns">Reset</button>
              </div>
              <div class="columns-popover-list">
                <div
                  v-for="(col, idx) in availableColumns"
                  :key="col.key"
                  class="col-option"
                  :class="{ 'col-option--locked': col.locked }"
                >
                  <label class="col-option-label">
                    <input
                      type="checkbox"
                      :checked="visibleColumns.some((v) => v.key === col.key)"
                      :disabled="col.locked"
                      @change="toggleColumnVisibility(col.key)"
                    />
                    <span>{{ col.label }}</span>
                  </label>
                  <div class="col-order-btns">
                    <button
                      type="button"
                      class="col-nudge-btn"
                      :disabled="idx === 0"
                      title="Move column left / up"
                      @click="nudgeColumnOrder(col.key, -1)"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      class="col-nudge-btn"
                      :disabled="idx === availableColumns.length - 1"
                      title="Move column right / down"
                      @click="nudgeColumnOrder(col.key, 1)"
                    >
                      ↓
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="segmented" title="Detail pane position">
            <span class="segmented-label muted">Detail:</span>
            <button
              v-for="m in [
                { id: 'bottom', label: 'Bottom' },
                { id: 'right', label: 'Right' },
                { id: 'hidden', label: 'Hide' },
              ]"
              :key="m.id"
              type="button"
              class="seg-btn"
              :class="{ 'seg-btn--active': detailMode === m.id }"
              @click="setDetailMode(m.id as DetailDockMode)"
            >
              {{ m.label }}
            </button>
          </div>
        </div>

        <div class="group">
          <input
            v-model="searchText"
            class="sb-input search-input"
            placeholder="Filter SQL, user, app, host, PID..."
          />
          <span v-if="lastUpdatedAt" class="muted mono">
            {{ lastUpdatedAt }} ({{ lastElapsedMs ?? 0 }}ms)<template v-if="truncated"> · truncated</template>
          </span>
        </div>
      </div>

      <div v-if="probe?.privilegeNotice" class="banner banner--warn">
        {{ probe.privilegeNotice }}
      </div>
      <div v-if="errorMsg" class="banner banner--error">
        <span>{{ errorMsg }}</span>
        <button v-if="consentRequired" class="sb-btn sb-btn--primary" @click="refreshAll(true)">
          Retry / Grant Access
        </button>
      </div>
    </header>

    <!-- Master-Detail Split Workspace -->
    <main ref="splitRootRef" class="workspace-split" :class="`workspace-split--${detailMode}`">
      <section class="top-pane" :style="masterPaneStyle">
        <div class="grid-scroll">
          <table class="session-table">
            <thead>
              <tr>
                <th class="col-chk"></th>
                <th
                  v-for="col in visibleColumns"
                  :key="col.key"
                  :data-col-key="col.key"
                  :class="{
                    'th-sortable': col.sortable,
                    'th-dragging': draggedColKey === col.key,
                    'th-drag-over': dragOverColKey === col.key,
                  }"
                  title="Drag to reorder column (click to sort)"
                  @mousedown="onColMouseDown(col.key, col.label, $event)"
                  @click="onColHeaderClick(col)"
                >
                  {{ col.label }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in filteredSessions"
                :key="row.rowKey"
                :class="[
                  `row--${row.statusCategory}`,
                  { 'row--selected': row.rowKey === selectedRowKey },
                ]"
                @click="selectSession(row)"
              >
                <td class="col-chk" @click.stop>
                  <input
                    type="checkbox"
                    :checked="checkedRowKeys.has(row.rowKey)"
                    :disabled="row.isSelf"
                    :title="row.isSelf ? 'Self-session protected' : 'Select for batch kill'"
                    @change="toggleChecked(row.rowKey)"
                  />
                </td>
                <td
                  v-for="col in visibleColumns"
                  :key="col.key"
                  :class="[
                    { mono: col.mono, truncate: col.truncate, 'sql-preview': col.key === 'sqlPreview' },
                  ]"
                  :title="
                    col.key === 'waitEvent'
                      ? `${row.waitType} ${row.waitEvent}`
                      : col.truncate || col.key === 'sqlPreview'
                        ? formatCellValue(row, col.key)
                        : undefined
                  "
                >
                  <template v-if="col.key === 'statusCategory'">
                    <span class="sb-badge" :class="`sb-badge--${row.statusCategory}`">
                      {{
                        row.isSelf
                          ? "SELF"
                          : row.statusCategory === "killed"
                            ? row.statusRaw.toUpperCase()
                            : row.statusCategory.toUpperCase()
                      }}
                    </span>
                  </template>
                  <template v-else-if="col.key === 'blockingBy'">
                    <span v-if="row.blockingBy" class="err-text">{{ row.blockingBy }}</span>
                    <span v-else-if="row.isBlocker" class="warn-text">BLOCKER</span>
                    <span v-else class="muted">-</span>
                  </template>
                  <template v-else-if="col.key === 'used_ublk'">
                    <span
                      v-if="row.extras.used_ublk !== null && row.extras.used_ublk !== undefined"
                      :class="row.statusCategory === 'killed' ? 'warn-text' : ''"
                    >
                      {{ row.extras.used_ublk }}
                    </span>
                    <span v-else class="muted">-</span>
                  </template>
                  <template v-else-if="col.key === 'elapsedSeconds'">
                    {{ formatDuration(row.elapsedSeconds) }}
                  </template>
                  <template v-else>
                    {{ formatCellValue(row, col.key) }}
                  </template>
                </td>
              </tr>
              <tr v-if="!filteredSessions.length">
                <td :colspan="visibleColumns.length + 1" class="empty-cell">
                  {{ loadingSessions ? "Loading sessions..." : "No matching sessions." }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <div
        v-if="detailMode !== 'hidden'"
        class="split-handle"
        :class="`split-handle--${detailMode}`"
        @mousedown="onSplitMouseDown"
      ></div>

      <!-- Detail Pane (Bottom or Right) -->
      <section v-if="detailMode !== 'hidden'" class="bottom-pane">
      <div class="tab-bar">
        <button
          v-for="t in [
            { id: 'sql', label: 'Current Statement' },
            { id: 'plan', label: 'Execution Plan' },
            { id: 'locks', label: 'Locks & Blocking' },
            { id: 'waits', label: 'Waits & Stats' },
            { id: 'info', label: 'Session Info' },
          ]"
          :key="t.id"
          class="tab-btn"
          :class="{ 'tab-btn--active': activeTab === t.id }"
          @click="activeTab = t.id as DetailTabId"
        >
          {{ t.label }}
        </button>

        <div class="tab-meta muted" v-if="activeSession">
          <span class="mono">
            Pinned: #{{ activeSession.id }} ({{ activeSession.username || "system" }})
          </span>
          <span v-if="freezeDetail" class="sb-badge sb-badge--idle_in_tx">FROZEN</span>
          <span v-if="detailLoading" class="muted">Loading...</span>
        </div>
      </div>

      <div class="tab-content">
        <div v-if="!activeSession" class="empty-detail">
          Select a session above to inspect its statement, execution plan, locks, waits, and metadata.
        </div>
        <div v-else-if="detailError" class="banner banner--error">{{ detailError }}</div>

        <!-- Tab 1: Current Statement -->
        <div v-else-if="activeTab === 'sql'" class="detail-panel">
          <div class="detail-actions">
            <button class="sb-btn" :disabled="!displayedSqlResult.text" @click="copyFullSql">
              {{ sqlCopied ? "Copied!" : "Copy SQL" }}
            </button>
            <button
              class="sb-btn"
              :class="{ 'sb-btn--primary': formatSqlEnabled }"
              :disabled="!rawCurrentSql"
              :title="formatSqlEnabled ? 'Switch back to raw SQL' : 'Format SQL for readability'"
              @click="formatSqlEnabled = !formatSqlEnabled"
            >
              {{ formatSqlEnabled ? "Raw SQL" : "Format SQL" }}
            </button>
            <button class="sb-btn" @click="loadActiveDetailTab">Reload</button>
            <span v-if="displayedSqlResult.warning" class="muted">
              {{ displayedSqlResult.warning }}
            </span>
          </div>
          <pre class="code-view mono"><template v-if="highlightedSqlTokens.length"><span
                v-for="(tok, idx) in highlightedSqlTokens"
                :key="idx"
                :class="tok.type !== 'plain' ? `sql-tok--${tok.type}` : undefined"
              >{{ tok.text }}</span></template><template v-else>(No active SQL text)</template></pre>
        </div>

        <!-- Tab 2: Execution Plan -->
        <ExecutionPlanPanel
          v-else-if="activeTab === 'plan'"
          :view-mode="planViewMode"
          :plan-result="planResult"
          :session="activeSession"
          :loading="detailLoading"
          @update:view-mode="handlePlanViewModeChange"
          @reload="loadActiveDetailTab"
        />

        <!-- Tab 3: Locks & Blocking -->
        <div v-else-if="activeTab === 'locks'" class="detail-panel">
          <div class="detail-actions">
            <button class="sb-btn" @click="loadActiveDetailTab">Reload</button>
          </div>
          <table class="detail-table">
            <thead>
              <tr>
                <th>Lock Type</th>
                <th>Mode</th>
                <th>State / Req</th>
                <th>Object / Resource</th>
                <th>Blocker / Holder</th>
                <th>Wait (s)</th>
                <th>Extra</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(l, idx) in locks" :key="idx">
                <td class="mono">{{ l.lockType }}</td>
                <td class="mono">{{ l.mode }}</td>
                <td>
                  <span class="sb-badge" :class="l.waiting ? 'sb-badge--blocked' : 'sb-badge--idle'">
                    {{ l.requestMode }}
                  </span>
                </td>
                <td class="mono">{{ l.objectName || "-" }}</td>
                <td class="mono">{{ l.holderId || "-" }}</td>
                <td class="mono">{{ l.waitSeconds ?? "-" }}</td>
                <td class="mono muted">{{ l.extra || "-" }}</td>
              </tr>
              <tr v-if="!locks.length">
                <td colspan="7" class="empty-cell">No lock rows returned for this session.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Tab 4: Waits & Stats -->
        <div v-else-if="activeTab === 'waits'" class="detail-panel">
          <div class="detail-actions">
            <button class="sb-btn" @click="loadActiveDetailTab">Reload</button>
          </div>
          <table class="detail-table">
            <thead>
              <tr>
                <th>Wait / Stat</th>
                <th>Category</th>
                <th>Count</th>
                <th>Time (ms)</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(w, idx) in waits" :key="idx">
                <td class="mono">{{ w.name }}</td>
                <td>{{ w.category }}</td>
                <td class="mono">{{ w.waitCount ?? "-" }}</td>
                <td class="mono">{{ w.timeMs ?? "-" }}</td>
                <td class="mono muted">{{ w.detail || "-" }}</td>
              </tr>
              <tr v-if="!waits.length">
                <td colspan="5" class="empty-cell">No wait statistics returned.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Tab 5: Session Info -->
        <div v-else-if="activeTab === 'info'" class="detail-panel">
          <table class="detail-table">
            <tbody>
              <tr><th>Engine</th><td class="mono">{{ activeSession.engine }}</td></tr>
              <tr><th>Session ID</th><td class="mono">{{ activeSession.id }}</td></tr>
              <tr><th>Serial# / Start</th><td class="mono">{{ activeSession.serialOrStart || "-" }}</td></tr>
              <tr><th>Username</th><td>{{ activeSession.username || "-" }}</td></tr>
              <tr><th>Database / Schema</th><td>{{ activeSession.database || "-" }}</td></tr>
              <tr><th>Status</th><td class="mono">{{ activeSession.statusRaw }} ({{ activeSession.statusCategory }})</td></tr>
              <tr><th>Program</th><td>{{ activeSession.program || "-" }}</td></tr>
              <tr><th>Client Host</th><td class="mono">{{ activeSession.clientHost || "-" }}</td></tr>
              <tr><th>Wait</th><td class="mono">{{ activeSession.waitType }} {{ activeSession.waitEvent }}</td></tr>
              <tr><th>Blocking By</th><td class="mono">{{ activeSession.blockingBy || "-" }}</td></tr>
              <tr v-for="(val, key) in activeSession.extras" :key="key">
                <th>{{ key }}</th>
                <td class="mono">{{ val ?? "-" }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>
    </main>

    <KillModal
      v-if="killModalOpen && selectedConnection && probe"
      :variant="variant"
      :connection="selectedConnection"
      :probe="probe"
      :sessions="killTargets"
      @close="killModalOpen = false"
      @executed="refreshAll(false)"
      @saved-state-changed="hasSavedSidecarDefault = $event"
    />

    <div
      v-if="directTcpModalOpen && variant === 'sidecar' && selectedConnection && selectedEngine"
      class="modal-backdrop"
    >
      <div class="modal-card">
        <div class="modal-header">
          <strong>Direct TCP Setup — {{ selectedConnection.name }}</strong>
          <button class="sb-btn" @click="directTcpModalOpen = false">Close</button>
        </div>
        <div class="modal-body">
          <SidecarTargetPanel
            :connection="selectedConnection"
            :engine="selectedEngine"
            :probe="probe"
            @saved-state-changed="hasSavedSidecarDefault = $event"
          />
        </div>
      </div>
    </div>

    <div
      v-if="dragGhost"
      class="col-drag-ghost"
      :style="{ left: `${dragGhost.x}px`, top: `${dragGhost.y}px` }"
    >
      {{ dragGhost.label }}
    </div>
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
}
.toolbar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--sb-border);
  background: var(--sb-bg-elevated);
}
.toolbar-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.dbtype-select {
  min-width: 135px;
}
.conn-select {
  min-width: 210px;
  max-width: 300px;
}
.search-input {
  width: 220px;
}
.toggle-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
  border: 1px solid var(--sb-border);
  border-radius: 5px;
  cursor: pointer;
  background: var(--sb-bg);
}
.banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 9px;
  border-radius: 5px;
  border: 1px solid;
}
.banner--warn {
  background: rgba(217, 119, 6, 0.12);
  border-color: rgba(217, 119, 6, 0.35);
  color: var(--sb-warn);
}
.banner--error {
  background: rgba(220, 38, 38, 0.12);
  border-color: rgba(220, 38, 38, 0.35);
  color: var(--sb-danger);
}
.workspace-split {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.workspace-split--right {
  flex-direction: row;
}
.top-pane {
  min-height: 120px;
  min-width: 240px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
}
.workspace-split--hidden .top-pane {
  flex: 1;
  width: 100%;
  height: 100%;
}
.columns-menu-wrap {
  position: relative;
}
.columns-popover {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 40;
  width: 230px;
  max-height: 320px;
  display: flex;
  flex-direction: column;
  background: var(--sb-bg);
  border: 1px solid var(--sb-border);
  border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  padding: 8px;
  gap: 6px;
}
.columns-popover-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--sb-border);
}
.columns-popover-list {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.col-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 2px 3px;
  border-radius: 4px;
}
.col-option:hover {
  background: var(--sb-bg-hover);
}
.col-option-label {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  flex: 1;
}
.col-option--locked .col-option-label {
  opacity: 0.7;
  cursor: default;
}
.col-order-btns {
  display: inline-flex;
  gap: 2px;
}
.col-nudge-btn {
  border: 1px solid var(--sb-border);
  background: var(--sb-bg-elevated);
  border-radius: 3px;
  padding: 0 5px;
  font-size: 10.5px;
  line-height: 18px;
  cursor: pointer;
}
.col-nudge-btn:hover:not(:disabled) {
  background: var(--sb-bg-hover);
}
.col-nudge-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.th-dragging {
  opacity: 0.45;
  cursor: grabbing !important;
}
.th-drag-over {
  box-shadow: inset 3px 0 0 var(--sb-accent);
  background: var(--sb-bg-selected) !important;
}
.col-drag-ghost {
  position: fixed;
  z-index: 200;
  pointer-events: none;
  padding: 4px 10px;
  border-radius: 5px;
  background: var(--sb-accent);
  color: var(--sb-accent-text);
  font-weight: 600;
  font-size: 11.5px;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
  white-space: nowrap;
}
.segmented {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--sb-border);
  border-radius: 5px;
  background: var(--sb-bg);
  overflow: hidden;
}
.segmented-label {
  padding: 0 6px;
  font-size: 11px;
}
.seg-btn {
  border: none;
  border-left: 1px solid var(--sb-border);
  background: transparent;
  padding: 3px 8px;
  cursor: pointer;
}
.seg-btn:hover {
  background: var(--sb-bg-hover);
}
.seg-btn--active {
  background: var(--sb-accent);
  color: var(--sb-accent-text);
}
.seg-btn--active:hover {
  background: var(--sb-accent);
}
.grid-scroll {
  flex: 1;
  overflow: auto;
}
.session-table,
.detail-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}
.session-table th,
.detail-table th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--sb-bg-elevated);
  border-bottom: 1px solid var(--sb-border);
  padding: 5px 8px;
  text-align: left;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
}
.session-table td,
.detail-table td {
  padding: 4px 8px;
  border-bottom: 1px solid var(--sb-border);
  white-space: nowrap;
}
.session-table tbody tr {
  cursor: pointer;
}
.session-table tbody tr:hover {
  background: var(--sb-bg-hover);
}
.row--blocked {
  background: rgba(220, 38, 38, 0.06);
}
.row--blocking {
  background: rgba(217, 119, 6, 0.06);
}
.row--killed {
  background: rgba(168, 85, 247, 0.07);
}
.row--selected {
  background: var(--sb-bg-selected) !important;
}
.col-chk {
  width: 26px;
  text-align: center;
}
.truncate {
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sql-preview {
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.split-handle {
  background: var(--sb-border);
  flex-shrink: 0;
}
.split-handle--bottom {
  height: 5px;
  cursor: row-resize;
}
.split-handle--right {
  width: 5px;
  cursor: col-resize;
}
.split-handle:hover {
  background: var(--sb-accent);
}
.bottom-pane {
  flex: 1;
  min-height: 140px;
  min-width: 260px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.tab-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 8px 0;
  border-bottom: 1px solid var(--sb-border);
  background: var(--sb-bg-elevated);
}
.tab-btn {
  padding: 6px 11px;
  border: 1px solid transparent;
  border-bottom: none;
  border-radius: 5px 5px 0 0;
  background: transparent;
  cursor: pointer;
  color: var(--sb-text-muted);
}
.tab-btn--active {
  background: var(--sb-bg);
  color: var(--sb-text);
  border-color: var(--sb-border);
  font-weight: 600;
}
.tab-meta {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 4px;
}
.tab-content {
  flex: 1;
  overflow: auto;
  padding: 8px 10px;
}
.detail-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  height: 100%;
}
.detail-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.code-view {
  margin: 0;
  padding: 10px;
  border: 1px solid var(--sb-border);
  border-radius: 6px;
  background: var(--sb-bg-elevated);
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  flex: 1;
}
.sql-tok--keyword {
  color: var(--sb-accent);
  font-weight: 600;
}
.sql-tok--string {
  color: var(--sb-ok);
}
.sql-tok--number {
  color: var(--sb-tok-number);
}
.sql-tok--bind {
  color: var(--sb-tok-bind);
  font-weight: 600;
}
.sql-tok--comment {
  color: var(--sb-text-muted);
  font-style: italic;
}
.sql-tok--operator {
  color: var(--sb-text-muted);
}
.empty-detail,
.empty-cell {
  padding: 20px;
  text-align: center;
  color: var(--sb-text-muted);
}
.muted {
  color: var(--sb-text-muted);
}
.err-text {
  color: var(--sb-danger);
  font-weight: 600;
}
.warn-text {
  color: var(--sb-warn);
  font-weight: 600;
}
</style>
