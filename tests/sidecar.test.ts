import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import oracledb from "oracledb";
import pkgJson from "../package.json";
import sidecarManifest from "../manifests/manifest.sidecar.json";
import universalManifest from "../manifests/manifest.universal.json";
import { dpapiProtect, dpapiUnprotect } from "../sidecar/src/dpapiStore";

describe("Sidecar runtime & DPAPI", () => {
  test("oracledb defaults to Thin mode (zero Instant Client)", () => {
    expect(oracledb.thin).toBe(true);
  });

  test("Windows DPAPI round-trip encrypts and decrypts secret", () => {
    const secret = "P@ssw0rd!Thaiทดสอบ#2026";
    const cipher = dpapiProtect(secret);
    expect(cipher).not.toContain(secret);
    expect(dpapiUnprotect(cipher)).toBe(secret);
  });
});

describe("Packaged .dbxp integrity", () => {
  test("package.json and both plugin manifests share the exact same version", () => {
    expect(universalManifest.version).toBe(pkgJson.version);
    expect(sidecarManifest.version).toBe(pkgJson.version);
  });

  const packages = [
    `dist/${universalManifest.id}-${universalManifest.version}-universal.dbxp`,
    `dist/${sidecarManifest.id}-${sidecarManifest.version}-windows-x64.dbxp`,
  ];

  for (const pkgPath of packages) {
    test(`${pkgPath} has valid manifest and SHA-256 checksums.json`, async () => {
      const abs = path.resolve(pkgPath);
      const zip = await JSZip.loadAsync(await readFile(abs));
      const checksumFile = zip.file("checksums.json");
      expect(checksumFile).not.toBeNull();
      const checksums = JSON.parse(await checksumFile!.async("string")) as {
        algorithm: string;
        files: Record<string, string>;
      };
      expect(checksums.algorithm).toBe("sha256");

      const dirEntries = Object.values(zip.files).filter(
        (f) => f.dir || f.name.endsWith("/"),
      );
      expect(dirEntries).toEqual([]);

      const actualEntries = Object.keys(zip.files).filter(
        (name) => !zip.files[name]!.dir && name !== "checksums.json" && name !== "signature.json",
      );
      expect(actualEntries.sort()).toEqual(Object.keys(checksums.files).sort());

      for (const rel of actualEntries) {
        const data = await zip.file(rel)!.async("nodebuffer");
        const digest = createHash("sha256").update(data).digest("hex");
        expect(digest).toBe(checksums.files[rel]);
      }

      const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
      expect(manifest.manifest_version).toBe(1);
      expect(manifest.entrypoints?.ui?.entry).toBe("ui/index.html");
    });
  }
});
