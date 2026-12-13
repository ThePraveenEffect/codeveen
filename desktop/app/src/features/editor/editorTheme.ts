// Crown Night — CodeVeen original editor theme (cool ink + ember
// accents, zero yellow). Lives in a .ts module, not the .tsx, because
// these are CodeMirror API values (HighlightStyle / EditorView.theme),
// not Tailwind classes — the UI-token ratchet scans .tsx for inline
// styling hex, and API theme data belongs with the other API data.
import { EditorView } from "@codemirror/view";
import { HighlightStyle } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

export const crownNight = HighlightStyle.define([
  { tag: t.keyword, color: "#7eb8ff" },
  { tag: [t.controlKeyword, t.moduleKeyword], color: "#c4a1ff" },
  { tag: [t.operatorKeyword, t.definitionKeyword], color: "#7eb8ff" },
  { tag: [t.string, t.special(t.string)], color: "#7dcea0" },
  { tag: t.regexp, color: "#f07a5c" },
  { tag: [t.number, t.integer, t.float], color: "#f0ab9a" },
  { tag: [t.bool, t.null, t.atom], color: "#7eb8ff" },
  { tag: t.comment, color: "#6a7280", fontStyle: "italic" },
  { tag: [t.typeName, t.className, t.namespace], color: "#5eead4" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#9ecbff" },
  { tag: [t.variableName, t.propertyName, t.attributeName], color: "#b7c9e0" },
  { tag: t.definition(t.variableName), color: "#b7c9e0" },
  { tag: t.tagName, color: "#7eb8ff" },
  { tag: t.attributeValue, color: "#7dcea0" },
  { tag: [t.operator, t.punctuation, t.bracket, t.separator], color: "#d7dbe3" },
  { tag: [t.meta, t.processingInstruction], color: "#c4a1ff" },
  { tag: t.heading, color: "#7eb8ff", fontWeight: "700" },
  { tag: t.link, color: "#5eead4", textDecoration: "underline" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.invalid, color: "#f87171" },
  { tag: t.self, color: "#7eb8ff" },
  { tag: t.macroName, color: "#7eb8ff" },
  { tag: t.labelName, color: "#f07a5c" },
  { tag: t.escape, color: "#f07a5c" },
]);

export function editorTheme(fontSize: number, fontFamily: string) {
  return EditorView.theme(
    {
      "&": {
        height: "100%",
        backgroundColor: "#0c0d11",
        color: "#d7dbe3",
        fontSize: `${fontSize}px`,
      },
      ".cm-scroller": {
        fontFamily,
        lineHeight: "1.55",
        overflow: "auto",
      },
      ".cm-content": { caretColor: "#f07a5c", padding: "12px 0" },
      ".cm-line": { padding: "0 12px" },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#f07a5c", borderLeftWidth: "2px" },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
        backgroundColor: "rgba(228,90,58,0.32) !important",
      },
      ".cm-activeLine": { backgroundColor: "rgba(255,255,255,0.035)" },
      ".cm-gutters": {
        backgroundColor: "#0c0d11",
        color: "#5a6272",
        borderRight: "1px solid rgba(255,255,255,0.075)",
      },
      ".cm-activeLineGutter": { backgroundColor: "transparent", color: "#f07a5c", fontWeight: "600" },
      ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 8px", minWidth: "44px" },
      ".cm-foldGutter .cm-gutterElement": { padding: "0 2px", color: "#5a6272" },
      ".cm-matchingBracket": {
        backgroundColor: "rgba(228,90,58,0.22)",
        outline: "1px solid rgba(228,90,58,0.55)",
      },
      ".cm-searchMatch": { backgroundColor: "rgba(228,90,58,0.28)", outline: "1px solid rgba(228,90,58,0.45)" },
      ".cm-searchMatch-selected": { backgroundColor: "rgba(228,90,58,0.55)" },
      ".cm-selectionMatch": { backgroundColor: "rgba(255,255,255,0.08)" },
      ".cm-minimap-gutter": { borderLeft: "1px solid rgba(255,255,255,0.075)" },
      ".cm-panels": {
        backgroundColor: "#151821",
        color: "#c9ced8",
        borderTop: "1px solid rgba(255,255,255,0.075)",
      },
      ".cm-panels.cm-panels-top": {
        borderBottom: "1px solid rgba(255,255,255,0.075)",
        borderTop: "none",
      },
      ".cm-panel.cm-search": { padding: "6px 10px" },
      ".cm-panel.cm-search input, .cm-panel.cm-search button, .cm-textfield, .cm-button": {
        backgroundColor: "#1c202b",
        color: "#eef0f4",
        border: "1px solid rgba(255,255,255,0.14)",
        borderRadius: "6px",
        fontSize: "12px",
      },
      ".cm-panel.cm-search input:focus, .cm-textfield:focus": {
        outline: "none",
        borderColor: "rgba(228,90,58,0.55)",
      },
      ".cm-panel.cm-search button[name=close], .cm-panel button[name=close]": {
        color: "#8b93a3",
        background: "transparent",
        border: "none",
      },
      ".cm-tooltip": {
        backgroundColor: "#151821",
        color: "#eef0f4",
        border: "1px solid rgba(255,255,255,0.14)",
        borderRadius: "8px",
      },
    },
    { dark: true },
  );
}
