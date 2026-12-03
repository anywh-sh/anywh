import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

// The editor's look comes entirely from the app theme's CSS variables — the
// same `--syntax-*` tokens the chat's code blocks use (`.hljs-*` in
// index.css), with the same mapping. Nothing here holds a literal colour:
// switching the app theme (built-in or custom) recolours an open editor
// without touching CodeMirror, because the browser resolves the variables.

const editorChrome = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--foreground)",
    backgroundColor: "var(--background)",
    // The size the terminal and most editors default to: code is read
    // here, not glanced at.
    fontSize: "calc(14px * var(--font-scale-ratio))",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.6",
  },
  ".cm-content": { caretColor: "var(--foreground)", paddingBlock: "8px" },
  // A little air between the line numbers and the code.
  ".cm-line": { paddingLeft: "10px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
  // One selection, drawn by CodeMirror's own layer: the browser's native
  // highlight is hidden, or a partial line got both (two tints stacked) and
  // a multi-line selection looked different from a word.
  ".cm-content ::selection, .cm-line::selection, .cm-line ::selection": { backgroundColor: "transparent !important" },
  ".cm-selectionBackground": { backgroundColor: "color-mix(in srgb, var(--primary) 22%, transparent)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--primary) 38%, transparent)",
  },
  // Other occurrences of the selected word: an outline, never the
  // selection's own fill, so the selection stays the one strong mark.
  ".cm-selectionMatch": { backgroundColor: "transparent", outline: "1px solid color-mix(in srgb, var(--primary) 55%, transparent)" },
  ".cm-gutters": {
    backgroundColor: "var(--background)",
    color: "var(--text-faint)",
    borderRight: "1px solid var(--border-soft)",
  },
  ".cm-lineNumbers .cm-gutterElement": { paddingInline: "12px 8px" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--surface-hover) 55%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--muted-foreground)" },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "transparent",
    outline: "1px solid var(--border)",
  },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--warn) 25%, transparent)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--warn) 45%, transparent)" },
  ".cm-panels": {
    backgroundColor: "var(--bg-elevated)",
    color: "var(--foreground)",
    fontFamily: "var(--font-mono)",
    fontSize: "calc(11px * var(--font-scale-ratio))",
  },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border-soft)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border-soft)" },
  ".cm-panel.cm-search input, .cm-panel.cm-search button": {
    fontFamily: "inherit",
    fontSize: "inherit",
    color: "var(--foreground)",
    backgroundColor: "var(--background)",
    border: "1px solid var(--border)",
    borderRadius: "0",
  },
  ".cm-panel.cm-search label": { fontSize: "inherit" },
  // Lines an agent just rewrote on disk (see changeFlash.ts): a tint that
  // fades out. Only the background animates — never layout.
  "@keyframes cm-agent-change-fade": {
    "0%, 40%": { backgroundColor: "color-mix(in srgb, var(--primary) 22%, transparent)" },
    "100%": { backgroundColor: "transparent" },
  },
  ".cm-agent-change": {
    animation: "cm-agent-change-fade 1500ms ease-out forwards",
  },
});

const highlightStyle = HighlightStyle.define([
  { tag: [t.comment, t.meta, t.processingInstruction], color: "var(--syntax-comment)", fontStyle: "italic" },
  {
    tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.modifier, t.definitionKeyword, t.moduleKeyword, t.bool, t.null, t.atom, t.tagName, t.self],
    color: "var(--syntax-keyword)",
  },
  { tag: [t.string, t.special(t.string), t.regexp, t.attributeName, t.attributeValue, t.character, t.escape], color: "var(--syntax-string)" },
  { tag: [t.number, t.integer, t.float, t.typeName, t.className, t.standard(t.variableName), t.namespace, t.unit], color: "var(--syntax-number)" },
  { tag: [t.function(t.definition(t.variableName)), t.definition(t.className), t.labelName], color: "var(--syntax-title)", fontWeight: "600" },
  // Markdown (and other markup): headings in the keyword tone so the outline
  // reads at a glance, links and inline code in the string tone, quotes as
  // comments, rules as keywords. The `#`, `**`, list bullets, backticks and
  // brackets themselves are `processingInstruction` — dimmed above. (Not
  // `t.list`: markdown tags a list's whole text with it, not its bullets.)
  { tag: t.heading, color: "var(--syntax-keyword)", fontWeight: "600" },
  { tag: [t.link, t.url], color: "var(--syntax-string)", textDecoration: "underline" },
  { tag: t.monospace, color: "var(--syntax-string)" },
  { tag: t.quote, color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: t.contentSeparator, color: "var(--syntax-keyword)" },
  { tag: t.strong, fontWeight: "600", color: "var(--syntax-title)" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.inserted, backgroundColor: "color-mix(in srgb, var(--primary) 15%, transparent)" },
  { tag: t.deleted, backgroundColor: "color-mix(in srgb, var(--destructive) 15%, transparent)" },
  { tag: t.invalid, color: "var(--destructive)" },
]);

export const editorTheme = [editorChrome, syntaxHighlighting(highlightStyle)];
