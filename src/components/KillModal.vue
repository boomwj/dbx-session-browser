<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { copyToClipboard, getBridge, type DbxConnectionSummary } from "../bridge/dbxBridge";
import { getKillOptionsForSession } from "../db/drivers";
import type {
  ConnectionProbe,
  PluginVariant,
  SessionRow,
  SidecarKillRequest,
  SidecarKillResponse,
} from "../types/session";
import SidecarTargetPanel from "./SidecarTargetPanel.vue";

const props = defineProps<{
  variant: PluginVariant;
  connection: DbxConnectionSummary;
  probe: ConnectionProbe;
  sessions: SessionRow[];
}>();

const emit = defineEmits<{
  close: [];
  executed: [];
  savedStateChanged: [saved: boolean];
}>();

const sidecarPanelRef = ref<InstanceType<typeof SidecarTargetPanel> | null>(null);

const eligibleSessions = computed(() => props.sessions.filter((s) => !s.isSelf));
const skippedSelfSessions = computed(() => props.sessions.filter((s) => s.isSelf));
const hasBackground = computed(() => eligibleSessions.value.some((s) => s.isBackground));
const isBatch = computed(() => eligibleSessions.value.length > 1);
const engine = computed(() => eligibleSessions.value[0]?.engine || props.sessions[0]?.engine || "postgres");

const actionOptions = computed(() => {
  const first = eligibleSessions.value[0] || props.sessions[0];
  if (!first) return [];
  try {
    return getKillOptionsForSession(first);
  } catch {
    return [];
  }
});

const selectedActionId = ref("");
watch(
  actionOptions,
  (opts) => {
    if (opts.length && !opts.some((o) => o.actionId === selectedActionId.value)) {
      selectedActionId.value = opts[0]!.actionId;
    }
  },
  { immediate: true },
);

const selectedAction = computed(() =>
  actionOptions.value.find((o) => o.actionId === selectedActionId.value),
);

const combinedSql = computed(() =>
  eligibleSessions.value
    .map((s) => {
      try {
        const opt = getKillOptionsForSession(s).find((o) => o.actionId === selectedActionId.value);
        return opt?.sql || "";
      } catch {
        return "";
      }
    })
    .filter(Boolean)
    .join("\n"),
);

const batchConfirmed = ref(false);
const copyFeedback = ref("");
const executing = ref(false);
const results = ref<Array<{ id: number | string; ok: boolean; message: string; statusOnlyOutput?: string }>>([]);
const sidecarError = ref("");
const lastExecutedActionId = ref("");

watch(selectedActionId, () => {
  if (lastExecutedActionId.value && lastExecutedActionId.value !== selectedActionId.value) {
    results.value = [];
    sidecarError.value = "";
    lastExecutedActionId.value = "";
  }
});

const hasExecutedCurrentAction = computed(
  () => lastExecutedActionId.value !== "" && lastExecutedActionId.value === selectedActionId.value,
);

const allSucceeded = computed(
  () =>
    hasExecutedCurrentAction.value &&
    !sidecarError.value &&
    results.value.length > 0 &&
    results.value.every((r) => r.ok),
);

const isStatusOnlyAction = computed(() => selectedActionId.value === "mssql_statusonly");

const executeButtonLabel = computed(() => {
  if (executing.value) return "Executing...";
  if (allSucceeded.value) {
    return isStatusOnlyAction.value ? "Check Again" : "Done";
  }
  if (hasExecutedCurrentAction.value) {
    return "Retry";
  }
  return `Execute ${selectedAction.value?.label || "Action"}`;
});

const executeButtonClass = computed(() => {
  if (allSucceeded.value && !isStatusOnlyAction.value) return "sb-btn--primary";
  return selectedAction.value?.dangerLevel === "kill" ? "sb-btn--danger" : "sb-btn--primary";
});

async function handleCopySql() {
  if (!combinedSql.value) return;
  await copyToClipboard(combinedSql.value);
  copyFeedback.value = "Copied SQL to clipboard! Paste into DBX Query Tab to execute.";
  setTimeout(() => (copyFeedback.value = ""), 3500);
}

const canExecuteSidecar = computed(() => {
  if (props.variant !== "sidecar") return false;
  if (!eligibleSessions.value.length) return false;
  if (isBatch.value && !batchConfirmed.value) return false;
  if (!sidecarPanelRef.value?.isFormReady) return false;
  return !executing.value;
});

async function handleExecuteSidecar() {
  const bridge = getBridge();
  const panel = sidecarPanelRef.value;
  if (!bridge || !panel || !canExecuteSidecar.value) return;
  executing.value = true;
  sidecarError.value = "";
  results.value = [];

  await panel.persistDefaults(true);
  const connPayload = panel.getPayload();

  try {
    lastExecutedActionId.value = selectedActionId.value;
    let anySucceeded = false;
    for (const s of eligibleSessions.value) {
      const payload: SidecarKillRequest = {
        ...connPayload,
        actionId: selectedActionId.value,
        sessionId: s.id,
        serialOrStart: s.serialOrStart,
        instId: s.instId,
      };
      try {
        const res = await bridge.invoke<SidecarKillResponse>("session/kill", payload, {
          timeoutMs: 30000,
        });
        const ok = Boolean(res?.ok);
        if (ok) anySucceeded = true;
        results.value.push({
          id: s.id,
          ok,
          message: res?.message || "Done",
          statusOnlyOutput: res?.statusOnlyOutput,
        });
      } catch (sessionErr) {
        results.value.push({
          id: s.id,
          ok: false,
          message: sessionErr instanceof Error ? sessionErr.message : String(sessionErr),
        });
      }
    }
    if (anySucceeded) {
      emit("executed");
    }
  } catch (err) {
    sidecarError.value = err instanceof Error ? err.message : String(err);
  } finally {
    executing.value = false;
  }
}
</script>

<template>
  <div class="modal-backdrop">
    <div class="modal-card">
      <div class="modal-header">
        <strong>
          {{ variant === "sidecar" ? "Kill / Cancel Session (Sidecar)" : "Kill / Cancel Session (Copy SQL)" }}
        </strong>
        <button class="sb-btn" :disabled="executing" @click="emit('close')">Close</button>
      </div>

      <div class="modal-body">
        <div v-if="skippedSelfSessions.length" class="alert alert--danger">
          Self-session protection: excluded your own monitoring session (ID
          {{ skippedSelfSessions.map((s) => s.id).join(", ") }}).
        </div>

        <div v-if="hasBackground" class="alert alert--warn">
          Warning: selection includes system/background session(s). Killing background processes may destabilize the database server.
        </div>

        <div v-if="connection.readOnly" class="alert alert--warn">
          Notice: this connection is marked Read-Only in DBX. Verify intent before terminating sessions.
        </div>

        <div v-if="!eligibleSessions.length" class="alert alert--danger">
          No eligible target sessions remaining after self-session protection.
        </div>

        <template v-else>
          <div class="section">
            <div class="section-label">Target Sessions ({{ eligibleSessions.length }})</div>
            <div class="target-list">
              <div v-for="s in eligibleSessions" :key="s.rowKey" class="target-item">
                <span class="mono">
                  <strong>#{{ s.id }}</strong>
                  <template v-if="s.engine === 'oracle'"> (SERIAL# {{ s.serialOrStart }}<template v-if="s.instId">, @{{ s.instId }}</template>)</template>
                </span>
                <span>{{ s.username || "-" }} · {{ s.program || "-" }}</span>
                <span class="mono muted">{{ (s.sqlPreview || "").slice(0, 90) || "(no sql)" }}</span>
              </div>
            </div>
          </div>

          <div class="section">
            <div class="section-label">Action</div>
            <div class="action-options">
              <label v-for="opt in actionOptions" :key="opt.actionId" class="radio-card">
                <input v-model="selectedActionId" type="radio" :value="opt.actionId" />
                <div>
                  <div><strong>{{ opt.label }}</strong></div>
                  <div class="muted">{{ opt.description }}</div>
                </div>
              </label>
            </div>
          </div>

          <div class="section">
            <div class="section-label">SQL Preview</div>
            <pre class="sql-box mono">{{ combinedSql }}</pre>
            <div class="row-actions">
              <button class="sb-btn sb-btn--primary" @click="handleCopySql">
                Copy Kill SQL
              </button>
              <span v-if="copyFeedback" class="ok-text">{{ copyFeedback }}</span>
            </div>
          </div>

          <label v-if="isBatch" class="checkbox-line">
            <input v-model="batchConfirmed" type="checkbox" />
            <span>I confirm batch operation on <strong>{{ eligibleSessions.length }}</strong> sessions</span>
          </label>

          <template v-if="variant === 'sidecar'">
            <SidecarTargetPanel
              ref="sidecarPanelRef"
              :connection="connection"
              :engine="engine"
              :probe="probe"
              @saved-state-changed="emit('savedStateChanged', $event)"
            />

            <div v-if="sidecarError" class="alert alert--danger">
              {{ sidecarError }}
            </div>

            <div v-if="results.length" class="results-box">
              <div v-for="r in results" :key="r.id" :class="r.ok ? 'ok-text' : 'err-text'">
                Session #{{ r.id }}: {{ r.message }}
                <pre v-if="r.statusOnlyOutput" class="sql-box mono">{{ r.statusOnlyOutput }}</pre>
              </div>
            </div>
          </template>
        </template>
      </div>

      <div class="modal-footer">
        <button class="sb-btn" :disabled="executing" @click="emit('close')">
          {{ hasExecutedCurrentAction ? "Close" : "Cancel" }}
        </button>
        <button
          v-if="variant === 'sidecar' && eligibleSessions.length"
          class="sb-btn"
          :class="executeButtonClass"
          :disabled="allSucceeded && !isStatusOnlyAction ? false : !canExecuteSidecar"
          @click="allSucceeded && !isStatusOnlyAction ? emit('close') : handleExecuteSidecar()"
        >
          {{ executeButtonLabel }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.section-label {
  font-weight: 600;
  font-size: 11.5px;
  color: var(--sb-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.alert {
  padding: 7px 10px;
  border-radius: 5px;
  border: 1px solid;
}
.alert--danger {
  background: rgba(220, 38, 38, 0.12);
  border-color: rgba(220, 38, 38, 0.35);
  color: var(--sb-danger);
}
.alert--warn {
  background: rgba(217, 119, 6, 0.12);
  border-color: rgba(217, 119, 6, 0.35);
  color: var(--sb-warn);
}
.target-list {
  max-height: 110px;
  overflow-y: auto;
  border: 1px solid var(--sb-border);
  border-radius: 5px;
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.target-item {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.action-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.radio-card {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  padding: 7px 9px;
  border: 1px solid var(--sb-border);
  border-radius: 5px;
  cursor: pointer;
}
.sql-box {
  margin: 0;
  padding: 8px;
  border-radius: 5px;
  border: 1px solid var(--sb-border);
  background: var(--sb-bg-elevated);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 110px;
  overflow-y: auto;
}
.row-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.checkbox-line {
  display: flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
}
.muted {
  color: var(--sb-text-muted);
}
.ok-text {
  color: var(--sb-ok);
  font-weight: 500;
}
.err-text {
  color: var(--sb-danger);
  font-weight: 500;
}
.results-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
</style>
