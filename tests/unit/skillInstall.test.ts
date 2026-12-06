import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildBundle, loadSkillTree } from "../../src/server/skill/bundle.js";
import { INSTALL_MANIFEST, installSkill, SkillInstallError } from "../../src/server/skill/install.js";

const SKILL = (v: string, extra = "") => `---\nname: browser-testing\ndescription: Install test skill.\nmetadata:\n  version: "${v}"\n---\n\n# Skill ${v}\n${extra}`;

function bundleOf(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-src-"));
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  }
  return buildBundle(loadSkillTree(dir));
}
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proj-"));
  return { root, target: path.join(root, ".claude", "skills", "browser-testing") };
}
const read = (t: string, p: string) => fs.readFileSync(path.join(t, p), "utf8");
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else out[r] = fs.readFileSync(path.join(dir, r), "utf8");
    }
  };
  walk("");
  return out;
};
const errCode = (fn: () => unknown) => {
  try {
    fn();
    return "no error";
  } catch (e) {
    return e instanceof SkillInstallError ? e.code : String(e);
  }
};

const V1 = { "SKILL.md": SKILL("1.0.0"), "references/a.md": "a1\n", "references/b.md": "b1\n", "workflows/old.md": "old\n" };
const V2 = { "SKILL.md": SKILL("1.1.0"), "references/a.md": "a2\n", "references/b.md": "b1\n", "references/new.md": "new\n" };

describe("skill installation", () => {
  it("installs the real bundle byte-exact, with a manifest, and leaves no staging behind", () => {
    const { root, target } = project();
    const text = buildBundle(loadSkillTree(path.resolve("resources/skills/browser-testing")));
    const r = installSkill(text, target);
    expect(r).toMatchObject({ action: "installed", version: "1.3.1" });
    const src = snapshot(path.resolve("resources/skills/browser-testing"));
    const got = snapshot(target);
    expect(JSON.parse(got[INSTALL_MANIFEST]!)).toMatchObject({ version: "1.3.1", bundleId: r.bundleId });
    delete got[INSTALL_MANIFEST];
    expect(got).toEqual(src);
    expect(fs.readdirSync(path.join(root, ".claude"))).toEqual(["skills"]);
    expect(fs.readdirSync(path.join(root, ".claude", "skills"))).toEqual(["browser-testing"]);
  });

  it("same version is a no-op; repair restores damaged files", () => {
    const { target } = project();
    const b = bundleOf(V1);
    installSkill(b, target);
    const before = snapshot(target);
    expect(installSkill(b, target)).toMatchObject({ action: "unchanged", keptModified: [] });
    expect(snapshot(target)).toEqual(before);
    fs.writeFileSync(path.join(target, "references/a.md"), "damaged\n");
    fs.rmSync(path.join(target, "references/b.md"));
    const r = installSkill(b, target);
    expect(r.action).toBe("unchanged");
    expect(r.keptModified).toEqual(["references/a.md", "references/b.md (missing; use repair)"]);
    expect(read(target, "references/a.md")).toBe("damaged\n");
    expect(installSkill(b, target, { repair: true })).toMatchObject({ action: "repaired", overwritten: ["references/a.md"] });
    expect(snapshot(target)["references/a.md"]).toBe("a1\n");
    expect(read(target, "references/b.md")).toBe("b1\n");
  });

  it("upgrades, removing dropped files and keeping local changes the new version does not touch", () => {
    const { target } = project();
    installSkill(bundleOf(V1), target);
    fs.writeFileSync(path.join(target, "references/b.md"), "b1 + local note\n");
    fs.writeFileSync(path.join(target, "references/mine.md"), "my own file\n");
    const r = installSkill(bundleOf(V2), target);
    expect(r).toMatchObject({ action: "updated", version: "1.1.0", previousVersion: "1.0.0", keptModified: ["references/b.md"], keptExtra: ["references/mine.md"], overwritten: [] });
    expect(read(target, "references/a.md")).toBe("a2\n");
    expect(read(target, "references/b.md")).toBe("b1 + local note\n");
    expect(read(target, "references/new.md")).toBe("new\n");
    expect(read(target, "references/mine.md")).toBe("my own file\n");
    expect(fs.existsSync(path.join(target, "workflows/old.md"))).toBe(false);
    expect(JSON.parse(read(target, INSTALL_MANIFEST)).version).toBe("1.1.0");
  });

  it("refuses to overwrite conflicting local edits unless forced, and refuses downgrades", () => {
    const { target } = project();
    installSkill(bundleOf(V1), target);
    fs.writeFileSync(path.join(target, "references/a.md"), "a1 edited\n");
    const before = snapshot(target);
    expect(errCode(() => installSkill(bundleOf(V2), target))).toBe("CONFLICT");
    expect(snapshot(target)).toEqual(before);
    expect(installSkill(bundleOf(V2), target, { force: true })).toMatchObject({ action: "updated", overwritten: ["references/a.md"] });
    expect(read(target, "references/a.md")).toBe("a2\n");
    const after = snapshot(target);
    expect(errCode(() => installSkill(bundleOf(V1), target))).toBe("DOWNGRADE");
    expect(snapshot(target)).toEqual(after);
  });

  it("rejects truncated or invalid bundles without touching the installation", () => {
    const { root, target } = project();
    installSkill(bundleOf(V1), target);
    const before = snapshot(target);
    const v2 = bundleOf(V2);
    for (const bad of [v2.slice(0, v2.length / 2), v2.replace(/\nBUNDLE COMPLETE:.*\n$/, "\n"), v2.replace("a2\n", "a3\n"), v2.replaceAll("references/new.md", "../new.md"), v2.replaceAll("references/new.md", "references/a.md")]) {
      expect(errCode(() => installSkill(bad, target))).toBe("BUNDLE_REJECTED");
      expect(snapshot(target)).toEqual(before);
    }
    expect(fs.existsSync(path.join(root, "new.md"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".claude", "skills", "new.md"))).toBe(false);
  });

  it("rolls back to the previous installation when a step fails", () => {
    const { root, target } = project();
    installSkill(bundleOf(V1), target);
    const before = snapshot(target);
    for (const stage of ["staged", "swapped"] as const) {
      const code = errCode(() =>
        installSkill(bundleOf(V2), target, {
          faultInjection: (s) => {
            if (s === stage) throw new Error(`disk full at ${s}`);
          },
        }),
      );
      expect(code).toBe("INSTALL_FAILED");
      expect(snapshot(target)).toEqual(before);
      expect(fs.readdirSync(path.join(root, ".claude"))).toEqual(["skills"]);
    }
    // A failed first install leaves nothing behind.
    const fresh = project();
    expect(errCode(() => installSkill(bundleOf(V1), fresh.target, { faultInjection: () => { throw new Error("boom"); } }))).toBe("INSTALL_FAILED");
    expect(fs.existsSync(fresh.target)).toBe(false);
  });

  it("refuses an install path through a symlink", () => {
    const { root } = project();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(root, ".claude", "skills"));
    } catch {
      return; // no symlink permission on this platform
    }
    expect(errCode(() => installSkill(bundleOf(V1), path.join(root, ".claude", "skills", "browser-testing")))).toBe("UNSAFE_TARGET");
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("installs both skills side by side, each only into its own folder", () => {
    const { root, target } = project();
    const ke = buildBundle(loadSkillTree(path.resolve("resources/skills/knowledge-extraction")));
    const keTarget = path.join(root, ".claude", "skills", "knowledge-extraction");
    expect(errCode(() => installSkill(ke, target))).toBe("UNSAFE_TARGET");
    expect(fs.existsSync(target)).toBe(false);
    installSkill(buildBundle(loadSkillTree(path.resolve("resources/skills/browser-testing"))), target);
    expect(installSkill(ke, keTarget)).toMatchObject({ action: "installed", version: "1.1.0" });
    expect(fs.readdirSync(path.join(root, ".claude", "skills")).sort()).toEqual(["browser-testing", "knowledge-extraction"]);
    expect(snapshot(keTarget)["SKILL.md"]).toBe(read(path.resolve("resources/skills/knowledge-extraction"), "SKILL.md"));
    expect(read(target, "SKILL.md")).toMatch(/^name: browser-testing$/m);
    // A folder that holds another skill is never replaced.
    const other = path.join(root, "x", ".claude", "skills", "knowledge-extraction");
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, "SKILL.md"), SKILL("9.0.0"));
    expect(errCode(() => installSkill(ke, other))).toBe("UNSAFE_TARGET");
    expect(read(other, "SKILL.md")).toBe(SKILL("9.0.0"));
  });
});
