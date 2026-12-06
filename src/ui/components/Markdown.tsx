import type { ReactNode } from "react";

/** A short one-word cell (an ID such as TC-01) stays on one line; the browser would break it at the hyphen. */
const oneWord = (cell: string): string | undefined => (/^\S{1,24}$/.test(cell.trim().replace(/`/g, "")) ? "nowrap" : undefined);

/**
 * Minimal, safe Markdown renderer for plans and reports. It produces React elements only (all text
 * is escaped by React); raw HTML is shown as text, and links are limited to http(s) and relative
 * paths. No dangerouslySetInnerHTML anywhere.
 */
export function safeHref(href: string): string | undefined {
  const h = href.trim();
  if (/^https?:\/\//i.test(h)) return h;
  if (/^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith("//")) return undefined;
  return h;
}

/** Maps a relative link (for example a screenshot next to a report) to the URL that serves it. */
type Resolve = (href: string) => string;

/** The few entities that the report writer uses to escape text; any other text stays as written. */
const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'", "\\|": "|" };
const decode = (s: string) => s.replace(/&lt;|&gt;|&amp;|&quot;|&#39;|\\\|/g, (e) => ENTITIES[e]!);

function inline(text: string, key: string, resolve?: Resolve): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(\[([^\]]+)\]\((<[^>]+>|[^)\s]+)\))|(<br\s*\/?>)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(decode(text.slice(last, m.index)));
    const k = `${key}-${i++}`;
    if (m[1]) out.push(<code key={k}>{decode(m[1].slice(1, -1))}</code>);
    else if (m[2]) out.push(<strong key={k}>{inline(m[2].slice(2, -2), k, resolve)}</strong>);
    else if (m[3]) out.push(<em key={k}>{inline(m[3].slice(1, -1), k, resolve)}</em>);
    else if (m[7]) out.push(<br key={k} />);
    else if (m[4]) {
      const raw = m[6]!.replace(/^<|>$/g, "");
      const safe = safeHref(raw);
      const href = safe && resolve && !/^https?:\/\//i.test(safe) && !safe.startsWith("/") && !safe.startsWith("#") ? resolve(safe) : safe;
      out.push(
        href ? (
          <a key={k} href={href} target="_blank" rel="noopener noreferrer">
            {decode(m[5]!)}
          </a>
        ) : (
          <span key={k}>{decode(m[5]!)}</span>
        ),
      );
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(decode(text.slice(last)));
  return out;
}

/** Splits a table row on `|`, but not on an escaped `\|`. */
const splitRow = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());

/** `resolve` maps relative links; without it they stay relative to the page. */
export function Markdown({ source, resolve }: { source: string; resolve?: Resolve }) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let n = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const key = `b${n++}`;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^```/.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      blocks.push(
        <pre key={key}>
          <code>{body.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = Math.min(6, h[1]!.length + 2);
      const Tag = `h${level}` as "h3";
      blocks.push(<Tag key={key}>{inline(h[2]!, key, resolve)}</Tag>);
      i++;
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1]!)) {
      const head = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i]!)) rows.push(splitRow(lines[i++]!));
      blocks.push(
        <table key={key} className="md-table">
          <thead>
            <tr>
              {head.map((c, j) => (
                <th key={j} className={oneWord(c)}>{inline(c, `${key}h${j}`, resolve)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={ri}>
                {r.map((c, j) => (
                  <td key={j} className={oneWord(c)}>{inline(c, `${key}r${ri}c${j}`, resolve)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }
    const listRe = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
    if (listRe.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      while (i < lines.length && listRe.test(lines[i]!)) items.push(listRe.exec(lines[i++]!)![2]!);
      const items$ = items.map((t, j) => {
        const box = /^\[([ xX])\]\s+(.*)$/.exec(t);
        return <li key={j}>{box ? <>{box[1] === " " ? "☐ " : "☑ "}{inline(box[2]!, `${key}i${j}`, resolve)}</> : inline(t, `${key}i${j}`, resolve)}</li>;
      });
      blocks.push(ordered ? <ol key={key}>{items$}</ol> : <ul key={key}>{items$}</ul>);
      continue;
    }
    if (/^>\s?/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) body.push(lines[i++]!.replace(/^>\s?/, ""));
      blocks.push(<blockquote key={key}>{inline(body.join(" "), key, resolve)}</blockquote>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|```|\s*([-*+]|\d+[.)])\s|>|\s*\|)/.test(lines[i]!)) para.push(lines[i++]!);
    if (!para.length) para.push(lines[i++]!);
    blocks.push(<p key={key}>{inline(para.join(" "), key, resolve)}</p>);
  }
  return <div className="markdown">{blocks}</div>;
}
