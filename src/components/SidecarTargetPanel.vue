<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { getBridge, type DbxConnectionSummary } from "../bridge/dbxBridge";
import type {
  ConnectionProbe,
  DbEngine,
  SidecarTargetConfig,
  SidecarTestResponse,
} from "../types/session";

const props = defineProps<{
  connection: DbxConnectionSummary;
  engine: DbEngine;
  probe: ConnectionProbe | null;
}>();

const emit = defineEmits<{
  savedStateChanged: [saved: boolean];
}>();

function detectedDefaults(): SidecarTargetConfig {
  const defaultPort =
    props.probe?.serverPort && props.probe.serverPort > 0
      ? props.probe.serverPort
      : props.engine === "oracle"
        ? 1521
        : props.engine === "sqlserver"
          ? 1433
          : props.engine === "mysql"
            ? 3306
            : props.engine === "clickhouse"
              ? 8123
              : 5432;

  return {
    connectionId: props.connection.id,
    engine: props.engine,
    host: props.probe?.serverHost || "127.0.0.1",
    port: defaultPort,
    database:
      props.engine === "oracle"
        ? props.probe?.oracleServiceName || props.probe?.currentDatabase || ""
        : props.probe?.currentDatabase || props.connection.database || "",
    username: props.probe?.currentUser || "",
    sslMode: "prefer",
    oracleConnectMode: "service",
    clickhouseProtocol: "http",
    encrypt: true,
    trustServerCertificate: true,
  };
}

const targetForm = reactive<SidecarTargetConfig>(detectedDefaults());

watch(
  () => targetForm.clickhouseProtocol,
  (proto) => {
    if (targetForm.engine !== "clickhouse") return;
    if (proto === "https" && targetForm.port === 8123) targetForm.port = 8443;
    else if (proto === "http" && targetForm.port === 8443) targetForm.port = 8123;
  },
);
const profileSource = ref<"saved" | "detected">("detected");
const savedAtLabel = ref<string>("");

const password = ref("");
const rememberPassword = ref(false);
const hasSavedPassword = ref(false);
const savedInDpapi = ref(false);
const useSavedPassword = ref(false);

const saving = ref(false);
const testing = ref(false);
const statusFeedback = ref<{ ok: boolean; text: string } | null>(null);

function applyConfig(cfg: Partial<SidecarTargetConfig>) {
  if (cfg.host !== undefined) targetForm.host = cfg.host;
  if (cfg.port !== undefined) targetForm.port = cfg.port;
  if (cfg.database !== undefined) targetForm.database = cfg.database;
  if (cfg.username !== undefined) targetForm.username = cfg.username;
  if (cfg.sslMode) targetForm.sslMode = cfg.sslMode;
  if (cfg.oracleConnectMode) targetForm.oracleConnectMode = cfg.oracleConnectMode;
  if (cfg.clickhouseProtocol) targetForm.clickhouseProtocol = cfg.clickhouseProtocol;
  if (typeof cfg.encrypt === "boolean") targetForm.encrypt = cfg.encrypt;
  if (typeof cfg.trustServerCertificate === "boolean") {
    targetForm.trustServerCertificate = cfg.trustServerCertificate;
  }
}

onMounted(async () => {
  const bridge = getBridge();
  if (!bridge) return;
  try {
    const saved = (await bridge.storage.get(`sidecarTarget:${props.connection.id}`)) as
      | Partial<SidecarTargetConfig>
      | null
      | undefined;
    if (saved && typeof saved === "object" && saved.host) {
      applyConfig(saved);
      profileSource.value = "saved";
      savedAtLabel.value = saved.updatedAt
        ? new Date(saved.updatedAt).toLocaleString()
        : "";
      emit("savedStateChanged", true);
    }
  } catch {
    // Ignore storage read failure
  }
  try {
    const check = await bridge.invoke<{
      hasSaved: boolean;
      inMemory?: boolean;
      inDpapi?: boolean;
    }>("credentials/hasSaved", {
      connectionId: props.connection.id,
    });
    hasSavedPassword.value = Boolean(check?.hasSaved);
    savedInDpapi.value = Boolean(check?.inDpapi);
    useSavedPassword.value = hasSavedPassword.value;
  } catch {
    hasSavedPassword.value = false;
  }
});

const isFormReady = computed(() => {
  if (!targetForm.host.trim() || !targetForm.username.trim() || !targetForm.port) {
    return false;
  }
  if (targetForm.engine === "clickhouse") return true;
  return useSavedPassword.value || password.value.length > 0;
});

async function persistDefaults(quiet = false): Promise<boolean> {
  const bridge = getBridge();
  if (!bridge) return false;
  saving.value = true;
  if (!quiet) statusFeedback.value = null;
  try {
    const nowIso = new Date().toISOString();
    const toSave: SidecarTargetConfig = {
      ...targetForm,
      updatedAt: nowIso,
    };
    await bridge.storage.set(`sidecarTarget:${props.connection.id}`, toSave);
    profileSource.value = "saved";
    savedAtLabel.value = new Date(nowIso).toLocaleString();
    emit("savedStateChanged", true);

    if (!useSavedPassword.value && password.value) {
      const pwRes = await bridge.invoke<{ inDpapi?: boolean }>("credentials/save", {
        connectionId: props.connection.id,
        password: password.value,
        rememberPassword: rememberPassword.value,
      });
      hasSavedPassword.value = true;
      savedInDpapi.value = Boolean(pwRes?.inDpapi);
      useSavedPassword.value = true;
      password.value = "";
    }

    if (!quiet) {
      statusFeedback.value = {
        ok: true,
        text: savedInDpapi.value
          ? "Saved default Direct TCP connection & DPAPI password."
          : "Saved default Direct TCP connection (password kept in session memory if entered).",
      };
    }
    return true;
  } catch (err) {
    if (!quiet) {
      statusFeedback.value = {
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      };
    }
    return false;
  } finally {
    saving.value = false;
  }
}

async function testConnection() {
  const bridge = getBridge();
  if (!bridge || !isFormReady.value) return;
  testing.value = true;
  statusFeedback.value = null;
  try {
    const res = await bridge.invoke<SidecarTestResponse>(
      "session/testConnection",
      {
        target: { ...targetForm },
        password: useSavedPassword.value ? "" : password.value,
        useSavedPassword: useSavedPassword.value,
      },
      { timeoutMs: 20000 },
    );
    statusFeedback.value = {
      ok: Boolean(res?.ok),
      text: res?.message || "Connection test succeeded.",
    };
  } catch (err) {
    statusFeedback.value = {
      ok: false,
      text: err instanceof Error ? err.message : String(err),
    };
  } finally {
    testing.value = false;
  }
}

async function resetToDetected() {
  const bridge = getBridge();
  applyConfig(detectedDefaults());
  profileSource.value = "detected";
  savedAtLabel.value = "";
  if (bridge) {
    await bridge.storage.delete(`sidecarTarget:${props.connection.id}`).catch(() => undefined);
  }
  emit("savedStateChanged", false);
  statusFeedback.value = {
    ok: true,
    text: "Reset fields to auto-detected DB values.",
  };
}

async function handleClearSavedPassword() {
  const bridge = getBridge();
  if (!bridge) return;
  await bridge.invoke("credentials/clearSaved", { connectionId: props.connection.id });
  hasSavedPassword.value = false;
  savedInDpapi.value = false;
  useSavedPassword.value = false;
}

defineExpose({
  isFormReady,
  persistDefaults,
  getPayload() {
    return {
      target: { ...targetForm },
      password: useSavedPassword.value ? "" : password.value,
      rememberPassword: rememberPassword.value,
      useSavedPassword: useSavedPassword.value,
    };
  },
});
</script>

<template>
  <div class="sidecar-box">
    <div class="sidecar-header">
      <div class="section-label">Direct TCP Connection (Sidecar Execution)</div>
      <span
        class="sb-badge"
        :class="profileSource === 'saved' ? 'sb-badge--active' : 'sb-badge--idle'"
        :title="savedAtLabel ? `Saved at ${savedAtLabel}` : 'Auto-detected from DB session'"
      >
        {{ profileSource === "saved" ? "Loaded from Saved Default" : "Auto-Detected from DB" }}
      </span>
    </div>

    <div class="muted" style="margin-bottom: 6px;">
      <template v-if="targetForm.engine === 'clickhouse'">
        Direct ClickHouse HTTP/HTTPS API (default port 8123; native TCP port 9000 is not supported). Cannot traverse DBX SSH tunnels or JumpServers.
      </template>
      <template v-else>
        Direct TCP only (cannot traverse DBX SSH tunnels, JumpServers, or SSO). For tunneled connections, use Copy Kill SQL in DBX Query Tab.
      </template>
    </div>

    <div class="form-grid">
      <label>
        <span>Host</span>
        <input v-model="targetForm.host" class="sb-input" placeholder="127.0.0.1" />
      </label>
      <label>
        <span>Port</span>
        <input v-model.number="targetForm.port" class="sb-input" type="number" />
      </label>
      <label>
        <span>{{ targetForm.engine === "oracle" ? "Service / SID" : "Database" }}</span>
        <input v-model="targetForm.database" class="sb-input" />
      </label>
      <label>
        <span>Username</span>
        <input v-model="targetForm.username" class="sb-input" />
      </label>
    </div>

    <div class="form-grid" style="margin-top: 6px;">
      <label v-if="targetForm.engine === 'oracle'">
        <span>Oracle Mode</span>
        <select v-model="targetForm.oracleConnectMode" class="sb-select">
          <option value="service">Service Name</option>
          <option value="sid">SID</option>
        </select>
      </label>
      <label v-if="targetForm.engine === 'postgres' || targetForm.engine === 'mysql'">
        <span>SSL Mode</span>
        <select v-model="targetForm.sslMode" class="sb-select">
          <option value="prefer">Prefer</option>
          <option value="require">Require</option>
          <option value="disable">Disable</option>
        </select>
      </label>
      <label v-if="targetForm.engine === 'clickhouse'">
        <span>Protocol</span>
        <select v-model="targetForm.clickhouseProtocol" class="sb-select">
          <option value="http">HTTP (default 8123)</option>
          <option value="https">HTTPS (8443)</option>
        </select>
      </label>
      <label v-if="targetForm.engine === 'sqlserver'">
        <span>TLS Encryption</span>
        <select v-model="targetForm.encrypt" class="sb-select">
          <option :value="true">Encrypt (Trust Server Cert)</option>
          <option :value="false">Disable Encrypt</option>
        </select>
      </label>

      <label>
        <span>Password</span>
        <div v-if="useSavedPassword" class="saved-pw-row">
          <span class="sb-badge sb-badge--active">
            {{ savedInDpapi ? "Using DPAPI Saved Password" : "Using Session Memory Password" }}
          </span>
          <button type="button" class="sb-btn" @click="useSavedPassword = false">Change</button>
          <button type="button" class="sb-btn" @click="handleClearSavedPassword">Forget</button>
        </div>
        <input
          v-else
          v-model="password"
          class="sb-input"
          type="password"
          placeholder="Enter DB password"
        />
      </label>
    </div>

    <label v-if="!useSavedPassword" class="checkbox-line" style="margin-top: 6px;">
      <input v-model="rememberPassword" type="checkbox" />
      <span>Remember password locally (Windows DPAPI encrypted)</span>
    </label>

    <div class="panel-actions">
      <button type="button" class="sb-btn" :disabled="saving" @click="persistDefaults(false)">
        {{ saving ? "Saving..." : "Save Defaults" }}
      </button>
      <button type="button" class="sb-btn" :disabled="testing || !isFormReady" @click="testConnection">
        {{ testing ? "Testing..." : "Test Connection" }}
      </button>
      <button
        v-if="profileSource === 'saved'"
        type="button"
        class="sb-btn"
        @click="resetToDetected"
      >
        Reset to Auto-Detected
      </button>
      <span v-if="savedAtLabel" class="muted" style="margin-left: auto;">
        Saved: {{ savedAtLabel }}
      </span>
    </div>

    <div
      v-if="statusFeedback"
      class="feedback-banner"
      :class="statusFeedback.ok ? 'feedback-banner--ok' : 'feedback-banner--err'"
    >
      {{ statusFeedback.text }}
    </div>
  </div>
</template>

<style scoped>
.sidecar-box {
  padding: 10px;
  border: 1px solid var(--sb-border);
  border-radius: 6px;
  background: var(--sb-bg-elevated);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sidecar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.section-label {
  font-weight: 600;
  font-size: 11.5px;
  color: var(--sb-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
}
.form-grid label {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.saved-pw-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.checkbox-line {
  display: flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
}
.panel-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
}
.feedback-banner {
  padding: 6px 9px;
  border-radius: 5px;
  border: 1px solid;
}
.feedback-banner--ok {
  background: rgba(22, 163, 74, 0.12);
  border-color: rgba(22, 163, 74, 0.35);
  color: var(--sb-ok);
}
.feedback-banner--err {
  background: rgba(220, 38, 38, 0.12);
  border-color: rgba(220, 38, 38, 0.35);
  color: var(--sb-danger);
}
.muted {
  color: var(--sb-text-muted);
}
</style>
