import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Official SemVer 2.0.0 regex (https://semver.org/)
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const PREID_RE = /^[0-9a-zA-Z-]+$/;

export function parseSemver(version) {
  const m = String(version).trim().match(SEMVER_RE);
  if (!m) {
    throw new Error(`Invalid SemVer 2.0.0 version: "${version}"`);
  }
  const prerelease = m[4]
    ? m[4].split(".").map((id) => (/^(0|[1-9]\d*)$/.test(id) ? Number(id) : id))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
    build: m[5] ? m[5].split(".") : [],
  };
}

export function formatSemver(v) {
  const base = `${v.major}.${v.minor}.${v.patch}`;
  const pre = v.prerelease.length ? `-${v.prerelease.join(".")}` : "";
  const build = v.build.length ? `+${v.build.join(".")}` : "";
  return `${base}${pre}${build}`;
}

export function bumpSemver(current, release, preid = "rc") {
  const parsed = parseSemver(current);

  if (
    release !== "major" &&
    release !== "minor" &&
    release !== "patch" &&
    release !== "premajor" &&
    release !== "preminor" &&
    release !== "prepatch" &&
    release !== "prerelease"
  ) {
    // Explicit SemVer 2.0.0 version
    return formatSemver(parseSemver(release));
  }

  if (preid && !PREID_RE.test(preid)) {
    throw new Error(`Invalid SemVer prerelease identifier: "${preid}"`);
  }

  const next = {
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
    prerelease: [...parsed.prerelease],
    build: [],
  };

  if (release === "major") {
    if (next.minor === 0 && next.patch === 0 && next.prerelease.length > 0) {
      next.prerelease = [];
    } else {
      next.major += 1;
      next.minor = 0;
      next.patch = 0;
      next.prerelease = [];
    }
    return formatSemver(next);
  }

  if (release === "minor") {
    if (next.patch === 0 && next.prerelease.length > 0) {
      next.prerelease = [];
    } else {
      next.minor += 1;
      next.patch = 0;
      next.prerelease = [];
    }
    return formatSemver(next);
  }

  if (release === "patch") {
    if (next.prerelease.length > 0) {
      next.prerelease = [];
    } else {
      next.patch += 1;
    }
    return formatSemver(next);
  }

  if (release === "premajor") {
    next.major += 1;
    next.minor = 0;
    next.patch = 0;
    next.prerelease = preid ? [preid, 0] : [0];
    return formatSemver(next);
  }

  if (release === "preminor") {
    next.minor += 1;
    next.patch = 0;
    next.prerelease = preid ? [preid, 0] : [0];
    return formatSemver(next);
  }

  if (release === "prepatch") {
    next.patch += 1;
    next.prerelease = preid ? [preid, 0] : [0];
    return formatSemver(next);
  }

  // prerelease
  if (next.prerelease.length === 0) {
    next.patch += 1;
    next.prerelease = preid ? [preid, 0] : [0];
    return formatSemver(next);
  }

  if (preid && next.prerelease[0] !== preid) {
    next.prerelease = [preid, 0];
    return formatSemver(next);
  }

  for (let i = next.prerelease.length - 1; i >= 0; i--) {
    if (typeof next.prerelease[i] === "number") {
      next.prerelease[i] += 1;
      return formatSemver(next);
    }
  }
  next.prerelease.push(0);
  return formatSemver(next);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  let release = "patch";
  let preid = "rc";

  for (const arg of args) {
    if (arg.startsWith("--preid=")) {
      preid = arg.slice("--preid=".length);
    } else if (!arg.startsWith("-")) {
      release = arg;
    }
  }

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = [
    path.join(root, "package.json"),
    path.join(root, "manifests", "manifest.universal.json"),
    path.join(root, "manifests", "manifest.sidecar.json"),
  ];

  const pkg = JSON.parse(await readFile(files[0], "utf8"));
  const current = String(pkg.version || "0.1.0");
  const nextVersion = bumpSemver(current, release, preid);

  for (const file of files) {
    const json = JSON.parse(await readFile(file, "utf8"));
    json.version = nextVersion;
    await writeFile(file, `${JSON.stringify(json, null, 2)}\n`, "utf8");
  }

  console.log(`Bumped SemVer (${release}): ${current} -> ${nextVersion}`);
}
