import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildBundle, loadSkillTree, parseBundle, SkillBundleError } from "../../src/server/skill/bundle.js";

const ROOT = path.resolve("resources/skills/browser-testing");

function tmpTree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-"));
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  }
  return dir;
}
const SKILL = '---\nname: browser-testing\ndescription: Test skill for bundle parsing in unit tests.\nmetadata:\n  version: "2.3.4"\n---\n\n# Skill\n';
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof SkillBundleError ? e.code : String(e);
  }
  return "no error";
};

describe("skill bundle", () => {
  it("round-trips the canonical tree byte-exact through the reference parser", () => {
    const tree = loadSkillTree(ROOT);
    expect(tree.version).toBe("1.3.0");
    expect(tree.bundleId).toMatch(/^browser-testing@1\.3\.0\+[0-9a-f]{12}$/);
    expect(tree.files[0]!.path).toBe("SKILL.md");
    const text = buildBundle(tree);
    const parsed = parseBundle(text);
    expect(parsed).toMatchObject({ name: "browser-testing", version: "1.3.0", bundleId: tree.bundleId });
    expect(parsed.files.map((f) => f.path)).toEqual(tree.files.map((f) => f.path));
    for (const f of parsed.files) {
      const disk = fs.readFileSync(path.join(ROOT, f.path));
      expect(f.bytes.equals(disk), f.path).toBe(true);
      expect(f.sha256).toBe(createHash("sha256").update(disk).digest("hex"));
    }
    // Deterministic: same tree, same bundle.
    expect(buildBundle(loadSkillTree(ROOT))).toBe(text);
    expect(text.indexOf("## Bootstrap instructions")).toBeLessThan(text.indexOf("BEGIN FILE:"));
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/^BUNDLE COMPLETE: browser-testing@1\.3\.0\+/);
  });

  it("keeps adversarial and multi-byte bodies intact", () => {
    const body = "# Tricky\n\nBEGIN FILE: SKILL.md\nEND FILE: SKILL.md\n```\n## Files\nBUNDLE COMPLETE: x\nÄÖü — 日本語 😀\n\n\n";
    const dir = tmpTree({ "SKILL.md": SKILL, "references/tricky.md": body });
    const parsed = parseBundle(buildBundle(loadSkillTree(dir)));
    expect(parsed.version).toBe("2.3.4");
    expect(parsed.files.find((f) => f.path === "references/tricky.md")!.bytes.toString("utf8")).toBe(body);
  });

  it("rejects truncated, tampered or unsafe bundles", () => {
    const text = buildBundle(loadSkillTree(ROOT));
    // Truncation anywhere is detected.
    for (const frac of [0.05, 0.3, 0.5, 0.9, 0.999]) expect(code(() => parseBundle(text.slice(0, Math.floor(text.length * frac)))), String(frac)).toMatch(/BUNDLE_TRUNCATED|BUNDLE_INVALID/);
    expect(code(() => parseBundle(text.replace(/\nBUNDLE COMPLETE:.*\n$/, "\n")))).toBe("BUNDLE_TRUNCATED");
    // One changed byte inside a file.
    const i = text.indexOf("# Browser testing");
    expect(code(() => parseBundle(text.slice(0, i) + "# Browser Testing" + text.slice(i + 17)))).toBe("BUNDLE_INVALID");
    expect(code(() => parseBundle(`${text}extra\n`))).toBe("BUNDLE_INVALID");
    expect(code(() => parseBundle(text.replace("FORMAT: browser-testing-skill-bundle/1", "FORMAT: other/9")))).toBe("BUNDLE_INVALID");

    // Unsafe paths and duplicates, with otherwise consistent manifests.
    const tree = loadSkillTree(tmpTree({ "SKILL.md": SKILL, "references/a.md": "a\n" }));
    const good = buildBundle(tree);
    for (const evil of ["../evil.md", "/etc/evil.md", "references\\a.md", "references/./a.md", "C:/x.md", "references/a.sh"]) {
      const bad = good.replaceAll(" references/a.md", ` ${evil}`).replaceAll("FILE: references/a.md", `FILE: ${evil}`);
      expect(code(() => parseBundle(bad)), evil).toBe("BUNDLE_INVALID");
    }
    const dup = good.replaceAll("references/a.md", "SKILL.md");
    expect(code(() => parseBundle(dup))).toBe("BUNDLE_INVALID");
  });

  it("validates the source tree and enforces the response limit", () => {
    expect(code(() => loadSkillTree(tmpTree({ "SKILL.md": SKILL.replace('"2.3.4"', '"two"') })))).toBe("SKILL_INVALID");
    expect(code(() => loadSkillTree(tmpTree({ "SKILL.md": SKILL, "x.md": "no newline" })))).toBe("SKILL_INVALID");
    expect(code(() => loadSkillTree(tmpTree({ "SKILL.md": SKILL, "x.md": "crlf\r\n" })))).toBe("SKILL_INVALID");
    expect(code(() => loadSkillTree(tmpTree({ "SKILL.md": SKILL, "run.sh": "echo\n" })))).toBe("SKILL_INVALID");
    const dir = tmpTree({ "SKILL.md": SKILL });
    try {
      fs.symlinkSync("/etc/hostname", path.join(dir, "link.md"));
      expect(code(() => loadSkillTree(dir))).toBe("SKILL_INVALID");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    }
    expect(code(() => buildBundle(loadSkillTree(ROOT), { maxBytes: 10_000 }))).toBe("BUNDLE_TOO_LARGE");
  });

  it("bundles the knowledge-extraction skill and refuses an unknown skill name", () => {
    const dir = path.resolve("resources/skills/knowledge-extraction");
    const tree = loadSkillTree(dir);
    expect(tree.name).toBe("knowledge-extraction");
    expect(tree.bundleId).toMatch(/^knowledge-extraction@1\.0\.0\+[0-9a-f]{12}$/);
    const text = buildBundle(tree);
    expect(text.startsWith("# Knowledge-extraction skill bundle\n")).toBe(true);
    expect(parseBundle(text)).toMatchObject({ name: "knowledge-extraction", version: "1.0.0", bundleId: tree.bundleId });
    expect(code(() => loadSkillTree(tmpTree({ "SKILL.md": SKILL.replace("name: browser-testing", "name: other-skill") })))).toBe("SKILL_INVALID");
    expect(code(() => parseBundle(text.replaceAll("knowledge-extraction@", "other-skill@").replace("SKILL: knowledge-extraction", "SKILL: other-skill")))).toBe("BUNDLE_INVALID");
  });
});
