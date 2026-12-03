import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { Compartment, EditorState, Text, Transaction } from "@codemirror/state";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { languages } from "@codemirror/language-data";
import { LanguageDescription, type LanguageSupport } from "@codemirror/language";
import { editorTheme } from "@/lib/editor/editorTheme";
import { changeFlash, flashEffects, scheduleFlashClear } from "@/lib/editor/changeFlash";
import { computeExternalUpdate } from "@/lib/editor/externalUpdate";

export function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** A document for `text` split on any line break — only a fallback for when
 * no editor is mounted; `CodeEditorHandle.toDoc` splits the way the editor
 * actually does. */
export function toEditorDoc(text: string): Text {
  return Text.of(normalizeLineBreaks(text).split("\n"));
}

export interface CodeEditorHandle {
  getText: () => string;
  /** Takes in a version of the file written by someone else (an agent) as
   * precise edits — viewport, cursor and undo history survive, and the
   * edits never enter the undo history themselves, so the person's Mod+Z
   * can't undo an agent's work. `flash` highlights the changed lines. */
  applyExternal: (text: string, flash: boolean, options?: { resetHistory?: boolean }) => void;
  /** `text` as this editor's document would hold it — split on the same
   * line separator — for a dirty check (`Text.eq`) that agrees with it. */
  toDoc: (text: string) => Text;
  focus: () => void;
}

interface CodeEditorProps {
  path: string;
  initialText: string;
  readOnly: boolean;
  /** Called on every document change — the caller decides what "dirty"
   * means against its own baseline (`toEditorDoc`). */
  onChange: (doc: Text) => void;
  onSave: () => void;
}

/**
 * A thin React shell around one CodeMirror 6 view. The view is created once
 * per mount and driven imperatively afterwards (`CodeEditorHandle`, the
 * compartments below): the document is never a React prop, because
 * re-rendering a multi-megabyte string on every keystroke is exactly what an
 * editor must not do.
 */
export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
  { path, initialText, readOnly, onChange, onSave },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const historyCompartment = useRef(new Compartment());
  const cancelFlashRef = useRef<() => void>(() => {});
  // The latest callbacks, read by extensions created once at mount.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initialText,
        extensions: [
          // A CRLF file stays CRLF when saved: `getText` joins lines with
          // the file's own separator.
          ...(initialText.includes("\r\n") ? [EditorState.lineSeparator.of("\r\n")] : []),
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          historyCompartment.current.of(history()),
          indentOnInput(),
          bracketMatching(),
          highlightSelectionMatches(),
          search({ top: true }),
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                onSaveRef.current();
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            indentWithTab,
          ]),
          editorTheme,
          changeFlash(),
          languageCompartment.current.of([]),
          readOnlyCompartment.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) onChangeRef.current(update.state.doc);
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      cancelFlashRef.current();
      view.destroy();
      viewRef.current = null;
    };
    // The view lives for the whole mount; later text arrives via the handle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Each language's parser is its own chunk, loaded the first time a file
  // of that language opens.
  useEffect(() => {
    const name = path.split("/").pop() ?? path;
    const description = LanguageDescription.matchFilename(languages, name);
    if (!description) return;
    let cancelled = false;
    const load: Promise<LanguageSupport> =
      description.name === "Markdown"
        ? // The stock markdown support leaves fenced code blocks plain; with
          // `codeLanguages` each block is highlighted in its own language,
          // loaded on demand like any file's. GFM base: tables, strikethrough,
          // task lists.
          import("@codemirror/lang-markdown").then(({ markdown, markdownLanguage }) => markdown({ base: markdownLanguage, codeLanguages: languages }))
        : description.load();
    load
      .then((support) => {
        if (cancelled) return;
        viewRef.current?.dispatch({ effects: languageCompartment.current.reconfigure(support) });
      })
      .catch((error: unknown) => {
        console.error("[anywh] failed to load editor language for", name, error);
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyCompartment.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
    });
  }, [readOnly]);

  useImperativeHandle(
    ref,
    () => ({
      getText: () => viewRef.current?.state.sliceDoc() ?? "",
      applyExternal: (text, flash, options) => {
        const view = viewRef.current;
        if (!view) return;
        // Positions are computed on "\n"-joined text, which is how the
        // document counts them whatever the file's line separator is.
        const update = computeExternalUpdate(view.state.doc.toString(), normalizeLineBreaks(text));
        if (update.changes.length === 0) {
          if (options?.resetHistory) {
            view.dispatch({ effects: historyCompartment.current.reconfigure([]) });
            view.dispatch({ effects: historyCompartment.current.reconfigure(history()) });
          }
          return;
        }
        // With a CRLF separator, CodeMirror only splits inserted text on
        // "\r\n" — a bare "\n" would land inside a line.
        const lineBreak = view.state.lineBreak;
        view.dispatch({
          changes: lineBreak === "\n" ? update.changes : update.changes.map((change) => ({ ...change, insert: change.insert.replace(/\n/g, lineBreak) })),
          effects: flash ? flashEffects(update.changedRanges) : [],
          annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)],
        });
        // Reloading over a discarded draft: undo must not bring pieces of it
        // back. Dropping the history extension and adding it again empties it.
        if (options?.resetHistory) {
          view.dispatch({ effects: historyCompartment.current.reconfigure([]) });
          view.dispatch({ effects: historyCompartment.current.reconfigure(history()) });
        }
        if (flash && update.changedRanges.length > 0) {
          cancelFlashRef.current();
          cancelFlashRef.current = scheduleFlashClear(view);
        }
      },
      toDoc: (text) => viewRef.current?.state.toText(text) ?? toEditorDoc(text),
      focus: () => viewRef.current?.focus(),
    }),
    [],
  );

  return <div ref={hostRef} className="h-full min-h-0 overflow-hidden" data-testid="code-editor" />;
});
