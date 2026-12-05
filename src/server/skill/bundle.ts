import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Skill distribution bundle (§7): the canonical skill tree from application resources, delivered as
 * one Markdown text. Byte lengths and SHA-256 checksums are computed from the actual file bytes.
 *
 * Layout (line-based; every boundary line carries the bundle tag, which never occurs in a body):
 *
 *   header + bootstrap instructions
 *   ## Manifest            -> fenced block of "<sha256> <bytes> <path>" lines
 *   BEGIN FILE: <path> [<tag>]
 *   <exactly <bytes> bytes of the file, which always ends with a newline>
 *   END FILE: <path> [<tag>]
 *   ...
 *   BUNDLE COMPLETE: <bundleId> files=<n> bytes=<total> [<tag>]
 */
export const BUNDLE_FORMAT = "browser-testing-skill-bundle/1";
export const SKILL_NAME = "browser-testing";
/** The skills the server distributes; each is a folder in resources/skills (plan 003 KD11). */
export const SKILL_NAMES = ["browser-testing", "knowledge-extraction"] as const;
export type SkillName = (typeof SKILL_NAMES)[number];
/**
 * Upper bound for one bundle response. Claude Code truncates MCP tool output above its token limit
 * (MAX_MCP_OUTPUT_TOKENS, 25 000 tokens by default); this stays well below it, and the tool fails
 * explicitly instead of returning a partial bundle.
 */
export const DEFAULT_MAX_BUNDLE_BYTES = 80_000;

export class SkillBundleError extends Error {
  constructor(
    message: string,
    readonly code: "SKILL_INVALID" | "BUNDLE_TOO_LARGE" | "BUNDLE_INVALID" | "BUNDLE_TRUNCATED",
  ) {
    super(message);
    this.name = "SkillBundleError";
  }
}

export interface SkillFile {
  path: string;
  bytes: Buffer;
  sha256: string;
}

export interface SkillTree {
  name: string;
  version: string;
  files: SkillFile[];
  /** Stable identifier of exactly this content: name@version+<content hash prefix>. */
  bundleId: string;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** Relative POSIX path rules shared by the builder and the parser. */
export function checkRelativePath(p: string): string | undefined {
  if (!p || p.length > 200) return "empty or too long";
  if (p.includes("\\") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return "must be a relative POSIX path";
  if (p.split("/").some((s) => s === "" || s === "." || s === "..")) return "contains an empty, '.' or '..' segment";
  if (!/^[A-Za-z0-9._/-]+$/.test(p)) return "contains characters outside [A-Za-z0-9._/-]";
  if (!p.endsWith(".md")) return "only Markdown files are allowed";
  return undefined;
}

/** The `name` in SKILL.md frontmatter; it must be one of SKILL_NAMES. */
export function readSkillName(skillMd: string): SkillName {
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(skillMd)?.[1];
  if (!fm) throw new SkillBundleError("SKILL.md has no frontmatter", "SKILL_INVALID");
  const name = /^name: (\S+)$/m.exec(fm)?.[1];
  if (!name || !(SKILL_NAMES as readonly string[]).includes(name)) throw new SkillBundleError(`SKILL.md frontmatter name is not one of ${SKILL_NAMES.join(", ")}`, "SKILL_INVALID");
  return name as SkillName;
}

/** The version in SKILL.md frontmatter. With `name`, the frontmatter name must be that skill. */
export function readSkillVersion(skillMd: string, name?: string): string {
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(skillMd)?.[1];
  if (!fm) throw new SkillBundleError("SKILL.md has no frontmatter", "SKILL_INVALID");
  const actual = readSkillName(skillMd);
  if (name && actual !== name) throw new SkillBundleError(`SKILL.md frontmatter name is not ${name}`, "SKILL_INVALID");
  const v = /^\s+version:\s*"?(\d+\.\d+\.\d+)"?\s*$/m.exec(fm)?.[1];
  if (!v) throw new SkillBundleError("SKILL.md frontmatter has no metadata.version (x.y.z)", "SKILL_INVALID");
  return v;
}

/** Loads and validates the canonical tree (no symlinks, Markdown only, LF, trailing newline). */
export function loadSkillTree(dir: string): SkillTree {
  const files: SkillFile[] = [];
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const a = path.join(abs, e.name);
      if (e.isSymbolicLink()) throw new SkillBundleError(`symlink in skill tree: ${r}`, "SKILL_INVALID");
      if (e.isDirectory()) walk(a, r);
      else if (e.isFile()) {
        const bad = checkRelativePath(r);
        if (bad) throw new SkillBundleError(`invalid skill file ${r}: ${bad}`, "SKILL_INVALID");
        const bytes = fs.readFileSync(a);
        const text = bytes.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(bytes)) throw new SkillBundleError(`${r} is not valid UTF-8`, "SKILL_INVALID");
        if (text.includes("\r")) throw new SkillBundleError(`${r} must use LF line endings`, "SKILL_INVALID");
        if (!text.endsWith("\n")) throw new SkillBundleError(`${r} must end with a newline`, "SKILL_INVALID");
        files.push({ path: r, bytes, sha256: sha256(bytes) });
      }
    }
  };
  if (!fs.existsSync(dir)) throw new SkillBundleError(`skill directory not found: ${dir}`, "SKILL_INVALID");
  walk(dir, "");
  files.sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path < b.path ? -1 : 1));
  const skill = files.find((f) => f.path === "SKILL.md");
  if (!skill) throw new SkillBundleError("SKILL.md is missing", "SKILL_INVALID");
  const text = skill.bytes.toString("utf8");
  const name = readSkillName(text);
  const version = readSkillVersion(text, name);
  const contentHash = sha256(files.map((f) => `${f.sha256} ${f.bytes.length} ${f.path}\n`).join(""));
  return { name, version, files, bundleId: `${name}@${version}+${contentHash.slice(0, 12)}` };
}

const tagOf = (tree: SkillTree) => tree.bundleId.slice(tree.bundleId.indexOf("+") + 1);

export function buildBundle(tree: SkillTree, opts: { maxBytes?: number } = {}): string {
  const tag = tagOf(tree);
  const total = tree.files.reduce((n, f) => n + f.bytes.length, 0);
  for (const f of tree.files)
    if (f.bytes.toString("utf8").includes(`[${tag}]`)) throw new SkillBundleError(`${f.path} contains the bundle tag`, "SKILL_INVALID");
  const title = tree.name === SKILL_NAME ? "Browser-testing" : tree.name.charAt(0).toUpperCase() + tree.name.slice(1);
  const head = `# ${title} skill bundle

FORMAT: ${BUNDLE_FORMAT}
SKILL: ${tree.name}
VERSION: ${tree.version}
BUNDLE-ID: ${tree.bundleId}
FILES: ${tree.files.length}
TOTAL-BYTES: ${total}

## Bootstrap instructions

This is one complete, self-describing installation bundle for the native Claude Code skill \`${tree.name}\`. The MCP server never writes to your filesystem; you install it.

1. Check completeness first: the last line must be \`BUNDLE COMPLETE: ${tree.bundleId} files=${tree.files.length} bytes=${total} [${tag}]\`. If it is missing or the response was truncated, stop and install nothing.
2. Use the approved project-local directory \`.claude/skills/${tree.name}/\` (ask before writing if permission is unclear). Compare with the installed version (\`metadata.version\` in its SKILL.md, or \`.bundle-manifest.json\`); if it equals ${tree.version} and no repair was requested, stop.
3. Parse deterministically, preferably with a local script: every file starts after a line \`BEGIN FILE: <path> [${tag}]\` and consists of exactly the manifest's byte count of UTF-8 bytes, immediately followed by the line \`END FILE: <path> [${tag}]\`. Never copy the boundary lines or anything outside them into a file.
4. Validate before writing: every manifest path appears exactly once, in order; no absolute paths, \`..\`, backslashes, duplicates, unlisted files or symlinks; byte lengths and SHA-256 checksums match; SKILL.md frontmatter has \`name: ${tree.name}\` and version ${tree.version}.
5. Write the tree into a sibling staging directory, validate it again, keep the previous version as a backup, and only then replace \`.claude/skills/${tree.name}/\`. If a previously installed file was modified locally (its checksum differs from the old \`.bundle-manifest.json\`), ask before overwriting. On any failure restore the backup.
6. Record \`.bundle-manifest.json\` (version, bundle ID, paths, checksums) in the skill directory, confirm the files and version, and reload or restart Claude Code if the skill is not recognized. The same procedure is in references/installation.md and SKILL.md.

## Manifest

\`\`\`text
${tree.files.map((f) => `${f.sha256} ${f.bytes.length} ${f.path}`).join("\n")}
\`\`\`

## Files

`;
  const parts: Buffer[] = [Buffer.from(head, "utf8")];
  for (const f of tree.files) {
    parts.push(Buffer.from(`BEGIN FILE: ${f.path} [${tag}]\n`, "utf8"), f.bytes, Buffer.from(`END FILE: ${f.path} [${tag}]\n\n`, "utf8"));
  }
  parts.push(Buffer.from(`BUNDLE COMPLETE: ${tree.bundleId} files=${tree.files.length} bytes=${total} [${tag}]\n`, "utf8"));
  const out = Buffer.concat(parts);
  const max = opts.maxBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  if (out.length > max) throw new SkillBundleError(`bundle is ${out.length} bytes, above the ${max}-byte response limit; refusing to send a truncated bundle`, "BUNDLE_TOO_LARGE");
  return out.toString("utf8");
}

export interface ParsedBundle {
  name: string;
  version: string;
  bundleId: string;
  files: SkillFile[];
}

/**
 * Reference parser: byte-exact extraction with full validation. Throws on any inconsistency, so a
 * truncated or tampered bundle never yields files.
 */
export function parseBundle(input: string | Buffer): ParsedBundle {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  const fail = (m: string, code: "BUNDLE_INVALID" | "BUNDLE_TRUNCATED" = "BUNDLE_INVALID"): never => {
    throw new SkillBundleError(m, code);
  };
  let pos = 0;
  const readLine = (): string | undefined => {
    if (pos >= buf.length) return undefined;
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) fail("bundle ends without a final newline", "BUNDLE_TRUNCATED");
    const line = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    return line;
  };
  const header = new Map<string, string>();
  const manifest: { sha256: string; bytes: number; path: string }[] = [];
  let inManifest = false;
  let line: string | undefined;
  while ((line = readLine()) !== undefined) {
    if (line === "## Files") break;
    const h = /^(FORMAT|SKILL|VERSION|BUNDLE-ID|FILES|TOTAL-BYTES): (.+)$/.exec(line);
    if (h && !header.has(h[1]!)) header.set(h[1]!, h[2]!);
    if (line === "## Manifest") {
      inManifest = true;
      continue;
    }
    if (inManifest) {
      if (line === "```") {
        if (manifest.length) inManifest = false;
        continue;
      }
      if (line === "```text" || line === "") continue;
      const m = /^([0-9a-f]{64}) (\d+) (\S+)$/.exec(line);
      if (!m) fail(`invalid manifest line: ${line}`);
      manifest.push({ sha256: m![1]!, bytes: Number(m![2]), path: m![3]! });
    }
  }
  if (line === undefined) fail("bundle has no file section", "BUNDLE_TRUNCATED");
  if (header.get("FORMAT") !== BUNDLE_FORMAT) fail(`unsupported bundle format ${header.get("FORMAT") ?? "(none)"}`);
  const bundleId = header.get("BUNDLE-ID") ?? fail("missing BUNDLE-ID");
  const version = header.get("VERSION") ?? fail("missing VERSION");
  const name = header.get("SKILL") ?? fail("missing SKILL");
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`invalid version ${version}`);
  if (bundleId !== `${name}@${version}+${bundleId.split("+")[1] ?? ""}` || !/\+[0-9a-f]{12}$/.test(bundleId)) fail(`invalid bundle ID ${bundleId}`);
  const tag = bundleId.split("+")[1]!;
  if (Number(header.get("FILES")) !== manifest.length) fail(`manifest lists ${manifest.length} files, header says ${header.get("FILES")}`);
  const seen = new Set<string>();
  for (const m of manifest) {
    const bad = checkRelativePath(m.path);
    if (bad) fail(`invalid path ${m.path}: ${bad}`);
    if (seen.has(m.path.toLowerCase())) fail(`duplicate path ${m.path}`);
    seen.add(m.path.toLowerCase());
  }
  if (!seen.has("skill.md")) fail("manifest has no SKILL.md");
  if (manifest.reduce((n, m) => n + m.bytes, 0) !== Number(header.get("TOTAL-BYTES"))) fail("TOTAL-BYTES does not match the manifest");

  const files: SkillFile[] = [];
  for (const m of manifest) {
    // Blank separator lines between sections are allowed.
    do line = readLine();
    while (line === "");
    if (line === undefined) fail(`bundle ends before file ${m.path}`, "BUNDLE_TRUNCATED");
    if (line !== `BEGIN FILE: ${m.path} [${tag}]`) fail(`expected BEGIN FILE for ${m.path}, got: ${line!.slice(0, 120)}`);
    if (pos + m.bytes > buf.length) fail(`file ${m.path} is truncated`, "BUNDLE_TRUNCATED");
    const bytes = Buffer.from(buf.subarray(pos, pos + m.bytes));
    pos += m.bytes;
    const end = readLine();
    if (end === undefined) fail(`bundle ends inside file ${m.path}`, "BUNDLE_TRUNCATED");
    if (end !== `END FILE: ${m.path} [${tag}]`) fail(`file ${m.path} does not end at its declared length`);
    const sum = sha256(bytes);
    if (sum !== m.sha256) fail(`checksum mismatch for ${m.path}`);
    files.push({ path: m.path, bytes, sha256: sum });
  }
  do line = readLine();
  while (line === "");
  const total = manifest.reduce((n, m) => n + m.bytes, 0);
  if (line !== `BUNDLE COMPLETE: ${bundleId} files=${manifest.length} bytes=${total} [${tag}]`) fail("completion marker missing or wrong", "BUNDLE_TRUNCATED");
  if (readLine() !== undefined) fail("unexpected content after the completion marker");
  const skill = files.find((f) => f.path === "SKILL.md")!;
  if (!(SKILL_NAMES as readonly string[]).includes(name)) fail(`unknown skill ${name}`);
  if (readSkillVersion(skill.bytes.toString("utf8"), name) !== version) fail("SKILL.md version differs from the bundle VERSION");
  return { name, version, bundleId, files };
}
