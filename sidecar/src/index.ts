import { createInterface } from "node:readline";
import sidecarManifest from "../../manifests/manifest.sidecar.json";
import type { SidecarKillRequest, SidecarTestRequest } from "../../src/types/session";
import {
  clearSavedPassword,
  hasSavedPassword,
  readSavedPassword,
  savePassword,
} from "./dpapiStore";
import { executeSidecarKill, testSidecarConnection } from "./killExecutor";

const PLUGIN_ID = sidecarManifest.id;
const PLUGIN_VERSION = sidecarManifest.version;

const sessionMemoryPasswords = new Map<string, string>();

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function sendResponse(id: string | number | null, result: unknown): void {
  const frame = JSON.stringify({ jsonrpc: "2.0", id, result });
  process.stdout.write(`${frame}\n`);
}

function sendError(id: string | number | null, code: number, message: string): void {
  const frame = JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
  process.stdout.write(`${frame}\n`);
}

async function handleMethod(
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  if (method === "plugin/initialize") {
    return {
      protocolVersion: 1,
      capabilities: [],
      plugin: {
        id: PLUGIN_ID,
        version: PLUGIN_VERSION,
      },
    };
  }

  if (method === "credentials/hasSaved") {
    const connectionId = String(params.connectionId || "");
    const inMemory = sessionMemoryPasswords.has(connectionId);
    const inDpapi = connectionId ? hasSavedPassword(connectionId) : false;
    return { hasSaved: inMemory || inDpapi, inMemory, inDpapi };
  }

  if (method === "credentials/save") {
    const connectionId = String(params.connectionId || "");
    const password = String(params.password || "");
    const persistDpapi = Boolean(params.rememberPassword);
    if (!connectionId || !password) {
      throw new Error("connectionId and password are required.");
    }
    sessionMemoryPasswords.set(connectionId, password);
    if (persistDpapi) {
      savePassword(connectionId, password);
    }
    return {
      ok: true,
      inMemory: true,
      inDpapi: persistDpapi || hasSavedPassword(connectionId),
    };
  }

  if (method === "credentials/clearSaved") {
    const connectionId = String(params.connectionId || "");
    if (connectionId) {
      sessionMemoryPasswords.delete(connectionId);
      clearSavedPassword(connectionId);
    }
    return { ok: true };
  }

  if (method === "session/testConnection") {
    const req = params as unknown as SidecarTestRequest;
    const connId = req?.target?.connectionId || "";
    if (!connId) throw new Error("Missing target.connectionId");
    const password = resolvePassword(
      connId,
      req.password,
      req.useSavedPassword,
      req?.target?.engine === "clickhouse",
    );
    const res = await testSidecarConnection(req.target, password);
    if (password) {
      sessionMemoryPasswords.set(connId, password);
    }
    return res;
  }

  if (method === "session/kill") {
    const req = params as unknown as SidecarKillRequest;
    const connId = req?.target?.connectionId || "";
    if (!connId) throw new Error("Missing target.connectionId");

    const password = resolvePassword(
      connId,
      req.password,
      req.useSavedPassword,
      req?.target?.engine === "clickhouse",
    );
    const res = await executeSidecarKill(req, password);
    if (password) {
      sessionMemoryPasswords.set(connId, password);
    }
    if (req.rememberPassword && req.password) {
      savePassword(connId, req.password);
    }
    return res;
  }

  throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
}

function resolvePassword(
  connectionId: string,
  supplied?: string,
  useSaved?: boolean,
  allowEmpty = false,
): string {
  let password = supplied || "";
  if (!password && useSaved) {
    password =
      sessionMemoryPasswords.get(connectionId) ?? readSavedPassword(connectionId) ?? "";
  }
  if (!password && !allowEmpty) {
    throw new Error("Password is required for Direct TCP connection.");
  }
  return password;
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: JsonRpcRequest;
  try {
    msg = JSON.parse(trimmed) as JsonRpcRequest;
  } catch (err) {
    console.error("[sidecar] invalid JSON line:", err);
    return;
  }

  const hasId = msg.id !== undefined && msg.id !== null;
  handleMethod(msg.method, msg.params || {})
    .then((result) => {
      if (hasId) sendResponse(msg.id!, result);
    })
    .catch((err) => {
      const code =
        typeof (err as { rpcCode?: number })?.rpcCode === "number"
          ? (err as { rpcCode: number }).rpcCode
          : -32000;
      const message = err instanceof Error ? err.message : String(err);
      if (hasId) sendError(msg.id!, code, message);
      else console.error("[sidecar] notification error:", message);
    });
});
