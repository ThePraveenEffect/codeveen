// Markdown renderer for agent replies: headings, bold, code, links,
// lists (bullet + numbered), tables, blockquotes, rules, and
// syntax-highlighted code blocks with copy button.
import { useState, type ReactNode } from "react";
import hljs from "highlight.js";
import { openExternal } from "../services/tauri";
import { ICONS, Icon } from "./icons";

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);

  const highlighted = (() => {
    try {
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      }
      if (code.length < 16000) {
        return hljs.highlightAuto(code).value;
      }
    } catch {
      // fall back to plain text
    }
    return null;
  })();

  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="my-2 overflow-hidden rounded-[9px] border border-line bg-code-bg">
      <div className="flex items-center justify-between border-b border-line bg-panel2/70 px-3 py-1 text-[10.5px] text-faint">
        <span className="font-mono uppercase tracking-wider">{lang || "code"}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-muted transition-colors hover:bg-panel3 hover:text-ink"
        >
          <Icon d={copied ? ICONS.check : ICONS.copy} size={11} />
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {highlighted ? (
        <pre className="hljs overflow-x-auto px-3 py-2.5 font-mono text-[12px] leading-relaxed">
          <code dangerouslySetInnerHTML={{ __html: highlighted }} />
        </pre>
      ) : (
        <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[12px] leading-relaxed text-ink-soft">
          {code}
        </pre>
      )}
    </div>
  );
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|~~[^~]+~~)/g);
  return parts.map((part, i) => {
    const key = keyPrefix + i;
    if (part.startsWith("**") && part.endsWith("**"))
      return (
        <b key={key} className="font-semibold text-ink">
          {part.slice(2, -2)}
        </b>
      );
    if (part.startsWith("`") && part.endsWith("`"))
      return (
        <code
          key={key}
          className="rounded bg-panel3 px-1.5 py-px font-mono text-[11.5px] text-amber2"
        >
          {part.slice(1, -1)}
        </code>
      );
    if (part.startsWith("~~") && part.endsWith("~~"))
      return (
        <s key={key} className="text-muted">
          {part.slice(2, -2)}
        </s>
      );
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (link)
      return (
        <button
          type="button"
          key={key}
          onClick={() => openExternal(link[2])}
          className="text-blue underline decoration-blue/40 underline-offset-2 hover:decoration-blue"
        >
          {link[1]}
        </button>
      );
    return <span key={key}>{part}</span>;
  });
}

function isTableRow(t: string): boolean {
  return t.startsWith("|") && t.endsWith("|") && t.includes("|", 1);
}

function isTableSep(t: string): boolean {
  return /^\|?[\s:|-]+\|?$/.test(t) && t.includes("-");
}

function tableCells(t: string): string[] {
  return t
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split("\n");
  const codeRef: { current: { lang: string; lines: string[] } | null } = { current: null };
  let table: string[][] | null = null;

  const flushTable = (key: string) => {
    if (!table || table.length === 0) return;
    const [head, ...rows] = table;
    blocks.push(
      <div key={key} className="my-2 overflow-x-auto rounded-[9px] border border-line">
        <table className="w-max min-w-full text-left text-[12px]">
          <thead>
            <tr className="bg-panel2">
              {head.map((c, i) => (
                <th key={i} className="px-2.5 py-1.5 font-semibold text-ink">
                  {renderInline(c, key + "h" + i)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r} className="border-t border-line">
                {row.map((c, i) => (
                  <td key={i} className="px-2.5 py-1.5 text-ink-soft">
                    {renderInline(c, key + "c" + r + i)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    );
    table = null;
  };

  lines.forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith("```")) {
      flushTable("t" + i);
      if (codeRef.current) {
        blocks.push(
          <CodeBlock
            key={i}
            lang={codeRef.current.lang}
            code={codeRef.current.lines.join("\n")}
          />,
        );
        codeRef.current = null;
      } else {
        codeRef.current = { lang: t.slice(3).trim().split(/\s+/)[0] || "", lines: [] };
      }
      return;
    }
    if (codeRef.current) {
      codeRef.current.lines.push(line);
      return;
    }
    if (isTableRow(t)) {
      if (isTableSep(t)) return;
      table = table || [];
      table.push(tableCells(t));
      return;
    }
    flushTable("t" + i);
    if (!t) return;
    if (/^#{1,6}\s/.test(t)) {
      const level = t.match(/^#+/)?.[0].length || 1;
      blocks.push(
        <div
          key={i}
          className={`mt-2 font-semibold text-ink ${level <= 2 ? "text-[14px]" : "text-[13px]"}`}
        >
          {renderInline(t.replace(/^#+\s*/, ""), "h" + i)}
        </div>,
      );
      return;
    }
    if (/^(-{3,}|\*{3,})$/.test(t)) {
      blocks.push(<div key={i} className="laser-divider my-2" />);
      return;
    }
    if (t.startsWith("> ")) {
      blocks.push(
        <div key={i} className="border-l-2 border-amber/50 pl-3 text-[13px] italic text-muted">
          {renderInline(t.slice(2), "q" + i)}
        </div>,
      );
      return;
    }
    const numbered = t.match(/^(\d+)[.)]\s+(.*)$/);
    if (numbered) {
      blocks.push(
        <div key={i} className="flex gap-2 text-[13px] text-ink-soft">
          <span className="flex-none font-mono text-[12px] text-amber2">{numbered[1]}.</span>
          <span>{renderInline(numbered[2], "n" + i)}</span>
        </div>,
      );
      return;
    }
    if (t.startsWith("- ") || t.startsWith("* ")) {
      blocks.push(
        <div key={i} className="flex gap-2 text-[13px] text-ink-soft">
          <span className="text-amber2">•</span>
          <span>{renderInline(t.slice(2), "l" + i)}</span>
        </div>,
      );
      return;
    }
    blocks.push(
      <p key={i} className="text-[13px] leading-relaxed text-ink-soft">
        {renderInline(t, "p" + i)}
      </p>,
    );
  });
  flushTable("tend");
  if (codeRef.current)
    blocks.push(
      <CodeBlock
        key="tail"
        lang={codeRef.current.lang}
        code={codeRef.current.lines.join("\n")}
      />,
    );
  return <div className="flex flex-col gap-1.5">{blocks}</div>;
}
