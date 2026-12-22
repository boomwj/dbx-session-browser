import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const repoSlug = process.argv[2] || "boomwj/dbx-session-browser";

const universalManifest = JSON.parse(
  readFileSync(path.join(root, "manifests", "manifest.universal.json"), "utf8"),
);
const sidecarManifest = JSON.parse(
  readFileSync(path.join(root, "manifests", "manifest.sidecar.json"), "utf8"),
);

function inspectArtifact(manifest, target) {
  const filename = `${manifest.id}-${manifest.version}-${target}.dbxp`;
  const filePath = path.join(root, "dist", filename);
  const buf = readFileSync(filePath);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const size = statSync(filePath).size;
  return {
    filename,
    target,
    version: manifest.version,
    url: `https://github.com/${repoSlug}/releases/download/v${manifest.version}/${filename}`,
    sha256,
    size,
  };
}

const publisherId = universalManifest.publisher;
const storeDir = path.join(root, "store");
mkdirSync(path.join(storeDir, "publishers"), { recursive: true });
mkdirSync(path.join(storeDir, "candidates"), { recursive: true });

const publisherJson = {
  id: publisherId,
  name: publisherId,
  status: "unverified",
};
writeFileSync(
  path.join(storeDir, "publishers", `${publisherId}.json`),
  `${JSON.stringify(publisherJson, null, 2)}\n`,
  "utf8",
);

const entries = [
  {
    manifest: universalManifest,
    target: "universal",
    tags: ["session-browser", "postgres", "oracle", "sqlserver", "mysql", "clickhouse"],
    releaseNotes:
      `Release v${universalManifest.version} (${universalManifest.id}). Universal variant remains strictly frontend-only (read-only session/SQL/plan/lock/wait inspection + 1-click Copy Kill SQL).`,
  },
  {
    manifest: sidecarManifest,
    target: "windows-x64",
    tags: ["session-browser", "postgres", "oracle", "sqlserver", "mysql", "clickhouse", "sidecar"],
    releaseNotes:
      `Release v${sidecarManifest.version} (${sidecarManifest.id}) with host.binary permission. Sidecar directly connects to user-configured databases over TCP/HTTP(S) (TLS cert verification disabled by default via rejectUnauthorized: false / trustServerCertificate: true) to execute Kill/Cancel commands and invokes powershell.exe for optional Windows DPAPI password encryption.`,
  },
];

for (const { manifest, target, tags, releaseNotes } of entries) {
  const artifact = inspectArtifact(manifest, target);
  const candidate = {
    schemaVersion: 1,
    id: manifest.id,
    publisher: manifest.publisher,
    version: manifest.version,
    name: manifest.name,
    description: manifest.description,
    icon: `https://raw.githubusercontent.com/${repoSlug}/v${manifest.version}/assets/plugin.svg`,
    tags,
    permissions: manifest.permissions,
    source: `https://github.com/${repoSlug}/tree/v${manifest.version}`,
    homepage: `https://github.com/${repoSlug}`,
    license: "MIT",
    releaseNotes,
    targets: [
      {
        target: artifact.target,
        url: artifact.url,
        sha256: artifact.sha256,
        size: artifact.size,
      },
    ],
  };
  const outPath = path.join(storeDir, "candidates", `${manifest.id}.json`);
  writeFileSync(outPath, `${JSON.stringify(candidate, null, 2)}\n`, "utf8");
  console.log(`Generated ${path.relative(root, outPath)} (${artifact.filename}: ${artifact.size} bytes, sha256=${artifact.sha256})`);
}
