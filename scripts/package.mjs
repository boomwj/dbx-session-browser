import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const variant = process.argv[2];

if (variant !== "universal" && variant !== "sidecar") {
  console.error("Usage: node scripts/package.mjs <universal|sidecar>");
  process.exit(1);
}

const isSidecar = variant === "sidecar";
const manifestPath = path.join(
  root,
  "manifests",
  isSidecar ? "manifest.sidecar.json" : "manifest.universal.json",
);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const uiDir = path.join(root, "build", isSidecar ? "ui-sidecar" : "ui-universal");
const distDir = path.join(root, "dist");
await mkdir(distDir, { recursive: true });

const target = isSidecar ? "windows-x64" : "universal";
const outFile = path.join(distDir, `${manifest.id}-${manifest.version}-${target}.dbxp`);

async function collectFiles(dir, prefix) {
  const entries = await readdir(dir, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      result.push(...(await collectFiles(full, rel)));
    } else if (entry.isFile()) {
      result.push({ rel, data: await readFile(full) });
    }
  }
  return result;
}

const entries = [
  { rel: "manifest.json", data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8") },
  { rel: "assets/plugin.svg", data: await readFile(path.join(root, "assets", "plugin.svg")) },
  ...(await collectFiles(uiDir, "ui")),
];

if (isSidecar) {
  const exePath = path.join(root, "build", "bin", "windows-x64", "session-browser-sidecar.exe");
  entries.push({
    rel: "bin/windows-x64/session-browser-sidecar.exe",
    data: await readFile(exePath),
  });
}

entries.sort((a, b) => a.rel.localeCompare(b.rel));

const zip = new JSZip();
const filesChecksums = {};
for (const item of entries) {
  const hash = createHash("sha256").update(item.data).digest("hex");
  filesChecksums[item.rel] = hash;
  zip.file(item.rel, item.data, {
    date: new Date("2026-01-01T00:00:00Z"),
    unixPermissions: item.rel.endsWith(".exe") ? 0o755 : 0o644,
    createFolders: false,
  });
}

const checksumsJson = `${JSON.stringify({ algorithm: "sha256", files: filesChecksums }, null, 2)}\n`;
zip.file("checksums.json", checksumsJson, {
  date: new Date("2026-01-01T00:00:00Z"),
  createFolders: false,
});

const buffer = await zip.generateAsync({
  type: "nodebuffer",
  compression: "DEFLATE",
  compressionOptions: { level: 6 },
});

await writeFile(outFile, buffer);
const sizeMb = (buffer.length / (1024 * 1024)).toFixed(2);
console.log(`Packaged ${outFile} (${entries.length} files, ${sizeMb} MB)`);
