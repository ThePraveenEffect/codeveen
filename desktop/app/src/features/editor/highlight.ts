// Syntax highlighting — VS Code colours code with TextMate grammars;
// highlight.js is the same idea (grammar rules -> token classes) in a
// bundle small enough for a desktop webview. Only the languages
// CodeVeen actually opens are registered, so the bundle stays lean.
// Token colours live in index.css (.hljs-*), Crown Night (no yellow).
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

const EXT_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  py: "python",
  css: "css",
  scss: "css",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  json: "json",
  jsonc: "json",
  md: "markdown",
  markdown: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  env: "ini",
  sql: "sql",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cc: "cpp",
  java: "java",
  go: "go",
};

const LANG_LABEL: Record<string, string> = {
  typescript: "TypeScript",
  javascript: "JavaScript",
  rust: "Rust",
  python: "Python",
  css: "CSS",
  xml: "HTML / XML",
  json: "JSON",
  markdown: "Markdown",
  bash: "Shell",
  yaml: "YAML",
  ini: "Config",
  sql: "SQL",
  c: "C",
  cpp: "C++",
  java: "Java",
  go: "Go",
};

export function extOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function languageForPath(path: string): string | null {
  const name = (path.split("/").pop() ?? "").toLowerCase();
  if (name === "dockerfile") return "bash";
  if (name === "makefile") return "bash";
  return EXT_LANG[extOf(path)] ?? null;
}

export function languageLabel(path: string): string {
  const lang = languageForPath(path);
  if (lang) return LANG_LABEL[lang] ?? lang;
  const ext = extOf(path);
  return ext ? ext.toUpperCase() : "Plain text";
}

/** Line-comment token per language (Ctrl+/). null = no line comment. */
export function lineCommentFor(path: string): string | null {
  const lang = languageForPath(path);
  switch (lang) {
    case "python":
    case "bash":
    case "yaml":
    case "ini":
      return "#";
    case "sql":
      return "--";
    case "xml":
    case "markdown":
    case "css":
    case "json":
      return null;
    default:
      return lang ? "//" : null;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Highlighted HTML for the editor's underlay. Plain-escapes when the
 *  language is unknown or the file is huge (highlighting 400 KB on
 *  every keystroke would stutter; VS Code caps tokenisation too). */
export function highlightToHtml(code: string, lang: string | null): string {
  if (!lang || code.length > 160_000) return escapeHtml(code);
  try {
    return hljs.highlight(code, { language: lang }).value;
  } catch {
    return escapeHtml(code);
  }
}
