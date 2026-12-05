import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseBundle, readSkillName, readSkillVersion, type ParsedBundle } from "./bundle.js";

/**
 * Reference installer for the skill bundle, run by the agent on the client machine (the MCP server
 * never writes client files). Validates the bundle, stages the complete tree outside the skills
 * directory, preserves local changes or reports conflicts, swaps atomically and rolls back on
 * failure.
 */
export const INSTALL_MANIFEST = ".bundle-manifest.json";

export interface InstalledManifest {
  skill: string;
  version: string;
  bundleId: string;
  installedAt: string;
  files: Record<string, string>;
}

export type InstallAction = "installed" | "updated" | "unchanged" | "repaired";

export interface InstallResult {
  action: InstallAction;
  version: string;
  previousVersion?: string;
  bundleId: string;
  target: string;
  /** Locally modified files whose content the new version does not change: kept as modified. */
  keptModified: string[];
  /** Files added locally (not part of any bundle): carried over. */
  keptExtra: string[];
  /** Locally modified files the new version changes: overwritten only with `force`. */
  overwritten: string[];
}

export class SkillInstallError extends Error {
  constructor(
    message: string,
    readonly code: "BUNDLE_REJECTED" | "CONFLICT" | "UNSAFE_TARGET" | "DOWNGRADE" | "INSTALL_FAILED",
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SkillInstallError";
  }
}

export interface InstallOptions {
  /** Overwrite locally modified files that the new version changes. */
  force?: boolean;
  /** Reinstall the same version (e.g. after files were damaged). */
  repair?: boolean;
  /** Allow installing an older version. */
  allowDowngrade?: boolean;
  /** Test hook: called after staging and after the swap, to simulate failures. */
  faultInjection?: (stage: "staged" | "swapped") => void;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const cmpVersion = (a: string, b: string) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

function listFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) throw new SkillInstallError(`installed skill contains a symlink: ${r}`, "UNSAFE_TARGET");
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** Refuses targets that are, or sit below, a symlink (writes could escape the project). */
function checkTarget(target: string): void {
  let p = path.resolve(target);
  const root = path.parse(p).root;
  while (p !== root) {
    if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink()) throw new SkillInstallError(`install path goes through a symlink: ${p}`, "UNSAFE_TARGET");
    if (path.basename(p) === ".claude") break;
    p = path.dirname(p);
  }
}

export function readInstalled(target: string): InstalledManifest | undefined {
  const f = path.join(target, INSTALL_MANIFEST);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8")) as InstalledManifest;
  const skill = path.join(target, "SKILL.md");
  if (!fs.existsSync(skill)) return undefined;
  // Installed without a manifest (e.g. copied by hand): version only, every file counts as local.
  const text = fs.readFileSync(skill, "utf8");
  return { skill: readSkillName(text), version: readSkillVersion(text), bundleId: "", installedAt: "", files: {} };
}

/** Installs or updates the skill in `target` (normally `.claude/skills/<skill name>`). */
export function installSkill(bundle: string | Buffer, target: string, opts: InstallOptions = {}): InstallResult {
  let parsed: ParsedBundle;
  try {
    parsed = parseBundle(bundle);
  } catch (e) {
    throw new SkillInstallError(`bundle rejected, nothing installed: ${(e as Error).message}`, "BUNDLE_REJECTED");
  }
  target = path.resolve(target);
  checkTarget(target);
  // Each skill has its own folder, so one skill never replaces another.
  if (path.basename(target) !== parsed.name) throw new SkillInstallError(`the ${parsed.name} skill installs only into a folder named ${parsed.name}`, "UNSAFE_TARGET");
  const existing = fs.existsSync(target) ? readInstalled(target) : undefined;
  if (existing && existing.skill !== parsed.name) throw new SkillInstallError(`${target} holds the ${existing.skill} skill; nothing changed`, "UNSAFE_TARGET");
  const base = { version: parsed.version, bundleId: parsed.bundleId, target, keptModified: [] as string[], keptExtra: [] as string[], overwritten: [] as string[] };
  const newFiles = new Map(parsed.files.map((f) => [f.path, f]));

  // Current state of an existing installation.
  const current = new Map<string, string>();
  if (existing) for (const r of listFiles(target)) if (r !== INSTALL_MANIFEST) current.set(r, sha256(fs.readFileSync(path.join(target, r))));
  if (existing && existing.version === parsed.version && !opts.repair) {
    // Same version: nothing to do. Local edits stay untouched and are reported.
    const modified = parsed.files.filter((f) => current.has(f.path) && current.get(f.path) !== f.sha256).map((f) => f.path);
    const missing = parsed.files.filter((f) => !current.has(f.path)).map((f) => f.path);
    return { ...base, action: "unchanged", previousVersion: existing.version, keptModified: [...modified, ...missing.map((m) => `${m} (missing; use repair)`)] };
  }
  if (existing && cmpVersion(parsed.version, existing.version) < 0 && !opts.allowDowngrade)
    throw new SkillInstallError(`installed version ${existing.version} is newer than bundle ${parsed.version}; nothing changed`, "DOWNGRADE");

  // Classify every current file against what was installed and what the new version brings.
  const staged = new Map<string, Buffer>(parsed.files.map((f) => [f.path, f.bytes]));
  const conflicts: string[] = [];
  const overwrite = opts.force || opts.repair;
  if (existing) {
    for (const [p, sum] of current) {
      const incoming = newFiles.get(p);
      const installedSum = existing.files[p];
      if (incoming && incoming.sha256 === sum) continue; // already identical
      const unmodified = installedSum !== undefined && installedSum === sum;
      if (!incoming) {
        if (installedSum === undefined) {
          staged.set(p, fs.readFileSync(path.join(target, p))); // added by the user: carry over
          base.keptExtra.push(p);
        } else if (!unmodified) {
          if (overwrite) base.overwritten.push(p);
          else conflicts.push(p); // modified locally, removed by the new version
        }
        continue;
      }
      if (unmodified) continue; // take the new version
      if (overwrite) base.overwritten.push(p);
      else if (installedSum !== undefined && incoming.sha256 === installedSum) {
        staged.set(p, fs.readFileSync(path.join(target, p))); // new version leaves it unchanged: keep the local edit
        base.keptModified.push(p);
      } else conflicts.push(p);
    }
    if (conflicts.length)
      throw new SkillInstallError(`locally modified files would be overwritten: ${conflicts.join(", ")}; nothing changed (use force to overwrite)`, "CONFLICT", { conflicts });
  }

  // Stage outside .claude/skills so Claude Code never discovers a half-written or backup skill.
  const work = path.join(path.dirname(path.dirname(target)), ".skill-install");
  const id = `${path.basename(target)}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const stage = path.join(work, `${id}.staging`);
  const backup = path.join(work, `${id}.previous`);
  fs.mkdirSync(stage, { recursive: true });
  let swapped = false;
  try {
    for (const [p, bytes] of staged) {
      const f = path.join(stage, ...p.split("/"));
      if (!f.startsWith(stage + path.sep)) throw new SkillInstallError(`path escapes the staging directory: ${p}`, "UNSAFE_TARGET");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, bytes, { flag: "wx" });
    }
    const manifest: InstalledManifest = { skill: parsed.name, version: parsed.version, bundleId: parsed.bundleId, installedAt: new Date().toISOString(), files: Object.fromEntries(parsed.files.map((f) => [f.path, f.sha256])) };
    fs.writeFileSync(path.join(stage, INSTALL_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    // Verify the staged tree byte-exact before touching the installed version.
    for (const f of parsed.files) {
      const want = staged.get(f.path)!;
      if (!fs.readFileSync(path.join(stage, f.path)).equals(want)) throw new SkillInstallError(`staged file differs: ${f.path}`, "INSTALL_FAILED");
    }
    if (readSkillVersion(fs.readFileSync(path.join(stage, "SKILL.md"), "utf8")) !== parsed.version && !base.keptModified.includes("SKILL.md"))
      throw new SkillInstallError("staged SKILL.md has the wrong version", "INSTALL_FAILED");
    opts.faultInjection?.("staged");

    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (existing || fs.existsSync(target)) fs.renameSync(target, backup);
    fs.renameSync(stage, target);
    swapped = true;
    opts.faultInjection?.("swapped");
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (e) {
    // Roll back: the previous installation (if any) is restored exactly.
    if (swapped) fs.rmSync(target, { recursive: true, force: true });
    if (fs.existsSync(backup)) fs.renameSync(backup, target);
    fs.rmSync(stage, { recursive: true, force: true });
    if (e instanceof SkillInstallError) throw e;
    throw new SkillInstallError(`installation failed and was rolled back: ${(e as Error).message}`, "INSTALL_FAILED");
  } finally {
    if (fs.existsSync(work) && fs.readdirSync(work).length === 0) fs.rmdirSync(work);
  }
  const action: InstallAction = !existing ? "installed" : existing.version === parsed.version ? "repaired" : "updated";
  return { action, ...base, ...(existing ? { previousVersion: existing.version } : {}) };
}
