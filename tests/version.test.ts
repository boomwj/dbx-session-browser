import { describe, expect, test } from "bun:test";
import { bumpSemver, parseSemver } from "../scripts/bump-version.mjs";

describe("SemVer 2.0.0 bumping", () => {
  test("parses standard, prerelease, and build metadata versions", () => {
    expect(parseSemver("1.2.3")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
      build: [],
    });
    expect(parseSemver("0.2.0-beta.1+win64")).toEqual({
      major: 0,
      minor: 2,
      patch: 0,
      prerelease: ["beta", 1],
      build: ["win64"],
    });
  });

  test("rejects non-SemVer strings such as leading zeroes or missing patch", () => {
    expect(() => parseSemver("01.0.0")).toThrow();
    expect(() => parseSemver("1.2")).toThrow();
    expect(() => parseSemver("v1.2.3")).toThrow();
  });

  test("bumps patch, minor, and major according to SemVer 2.0.0", () => {
    expect(bumpSemver("0.1.1", "patch")).toBe("0.1.2");
    expect(bumpSemver("0.1.1", "minor")).toBe("0.2.0");
    expect(bumpSemver("0.1.1", "major")).toBe("1.0.0");
    // Prerelease graduation
    expect(bumpSemver("0.2.0-rc.2", "patch")).toBe("0.2.0");
    expect(bumpSemver("0.2.0-rc.2", "minor")).toBe("0.2.0");
    expect(bumpSemver("1.0.0-alpha.1", "major")).toBe("1.0.0");
    expect(bumpSemver("1.2.0-alpha.1", "major")).toBe("2.0.0");
  });

  test("bumps prerelease versions with preid", () => {
    expect(bumpSemver("0.1.1", "preminor", "beta")).toBe("0.2.0-beta.0");
    expect(bumpSemver("0.2.0-beta.0", "prerelease", "beta")).toBe("0.2.0-beta.1");
    expect(bumpSemver("0.2.0-beta.1", "prerelease", "rc")).toBe("0.2.0-rc.0");
    expect(bumpSemver("0.2.0-rc.0", "patch")).toBe("0.2.0");
  });

  test("accepts explicit valid SemVer target", () => {
    expect(bumpSemver("0.1.1", "1.0.0-alpha.1")).toBe("1.0.0-alpha.1");
  });
});
