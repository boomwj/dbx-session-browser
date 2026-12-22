import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function secretsFilePath(): string {
  const base =
    process.env.DBX_PLUGIN_DATA_DIR ||
    path.join(os.homedir(), ".dbx-session-browser");
  if (!existsSync(base)) {
    mkdirSync(base, { recursive: true });
  }
  return path.join(base, "dpapi-secrets.json");
}

function runDpapiScript(script: string, stdinBase64: string): string {
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      input: stdinBase64,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    },
  );
  if (res.status !== 0) {
    throw new Error(res.stderr?.trim() || "Windows DPAPI operation failed");
  }
  return (res.stdout || "").trim();
}

export function dpapiProtect(plaintext: string): string {
  const inputB64 = Buffer.from(plaintext, "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in=[Console]::In.ReadToEnd().Trim()",
    "$raw=[Convert]::FromBase64String($in)",
    "$enc=[System.Security.Cryptography.ProtectedData]::Protect($raw,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($enc))",
  ].join(";");
  return runDpapiScript(script, inputB64);
}

export function dpapiUnprotect(cipherB64: string): string {
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in=[Console]::In.ReadToEnd().Trim()",
    "$enc=[Convert]::FromBase64String($in)",
    "$raw=[System.Security.Cryptography.ProtectedData]::Unprotect($enc,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($raw))",
  ].join(";");
  const outB64 = runDpapiScript(script, cipherB64);
  return Buffer.from(outB64, "base64").toString("utf8");
}

function loadStore(): Record<string, string> {
  const file = secretsFilePath();
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveStore(map: Record<string, string>): void {
  const file = secretsFilePath();
  writeFileSync(file, JSON.stringify(map, null, 2), "utf8");
}

export function hasSavedPassword(connectionId: string): boolean {
  const store = loadStore();
  return typeof store[connectionId] === "string" && store[connectionId].length > 0;
}

export function savePassword(connectionId: string, password: string): void {
  const store = loadStore();
  store[connectionId] = dpapiProtect(password);
  saveStore(store);
}

export function readSavedPassword(connectionId: string): string | null {
  const store = loadStore();
  const cipher = store[connectionId];
  if (!cipher) return null;
  return dpapiUnprotect(cipher);
}

export function clearSavedPassword(connectionId: string): void {
  const store = loadStore();
  if (connectionId in store) {
    delete store[connectionId];
    saveStore(store);
  }
}
