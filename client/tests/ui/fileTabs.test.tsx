import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { fakeDigest, installFakeRelay, type FakeRelay } from "./helpers/fakeRelay";
import { renderApp } from "./helpers/renderApp";
import { seedShellProfile } from "./helpers/seedProfile";
import { en } from "@/i18n/en";

// Same Tauri shims as panelToggles.test.tsx: ChatPanel and the files pane
// call getCurrentWebview() on mount, which throws outside a real Tauri shell.
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: () => [] }));
// The unsaved-edits guard asks through the native dialog plugin.
const confirmMock = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: confirmMock }));

const ROOT = "/home/user/project";
const FILE = `${ROOT}/src/app.ts`;
const ORIGINAL = "export const answer = 41;\nexport const name = 'anywh';\n";
const viewer = en.panels.files.viewer;

// The files pane and the editor are lazy chunks (the tree, CodeMirror); the
// first mount loads and transforms them, which on a slow runner is seconds.
const SLOW = { timeout: 10_000 };
const TEST_TIMEOUT = 25_000;

beforeAll(async () => {
  await Promise.all([import("@/components/files/FilesPanel"), import("@/components/files/FileTabView")]);
}, 60_000);

let relay: FakeRelay;

beforeEach(() => {
  confirmMock.mockReset();
  localStorage.clear();
  seedShellProfile();
  relay = installFakeRelay("fake reply", { files: { root: ROOT, contents: { [FILE]: ORIGINAL, [`${ROOT}/README.md`]: "# Project\n", [`${ROOT}/NOTES.md`]: "```ts\nconst x = 1;\n```\n", [`${ROOT}/.env`]: "KEY=1\n" } } });
});

afterEach(() => {
  cleanup();
  relay.uninstall();
});

function chatSocket() {
  const socket = [...relay.sockets].reverse().find((candidate) => {
    const url = new URL(candidate.url);
    return url.pathname === "/" && url.searchParams.has("session");
  });
  if (!socket) throw new Error("the conversation's socket is not open yet");
  return socket;
}

/** CodeMirror's content is a `contenteditable` whose text input runs through
 * the webview's editing pipeline, which happy-dom doesn't have — so typing is
 * done the way CodeMirror's own input handling ends up doing it: a user
 * transaction on the view behind the editor on screen. */
function editorView(): EditorView {
  const content = document.querySelector(".cm-content");
  if (!(content instanceof HTMLElement)) throw new Error("no editor on screen");
  // The editor takes focus when the file opens. With focus, every update
  // syncs the DOM selection, and happy-dom answers that with a synchronous
  // `selectionchange` (a browser fires it later) that re-enters the update.
  // Nothing under test depends on focus, so it is dropped first.
  content.blur();
  const view = EditorView.findFromDOM(content);
  if (!view) throw new Error("no editor view");
  return view;
}

function typeAtStart(text: string): void {
  const view = editorView();
  view.dispatch({ changes: { from: 0, insert: text }, userEvent: "input.type" });
}

function editorText(): string {
  return editorView().state.doc.toString();
}

async function openFileFromTree(user: ReturnType<typeof userEvent.setup>, clicks: 1 | 2 = 1): Promise<void> {
  await user.click(await screen.findByRole("button", { name: en.shell.sidebar.newConversation }));
  await screen.findByLabelText(en.chat.composer.placeholder);
  chatSocket().emitMessage({ type: "cwd_state", cwd: ROOT, locked: false });
  await vi.waitFor(() => expect(screen.getByLabelText(en.panels.openFiles)).toBeEnabled(), SLOW);
  await user.click(screen.getByLabelText(en.panels.openFiles));
  await user.click(await screen.findByRole("button", { name: "src" }, SLOW));
  const row = await screen.findByRole("button", { name: "app.ts" }, SLOW);
  if (clicks === 2) await user.dblClick(row);
  else await user.click(row);
  await vi.waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull(), SLOW);
  await vi.waitFor(() => expect(editorText()).toBe(ORIGINAL), SLOW);
}

describe("file tabs — open, edit, save", () => {
  it("a file picked in the tree opens as a tab of its own, next to the conversation, in the editor", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);

    const tabs = screen.getAllByRole("tab");
    const names = tabs.map((tab) => tab.textContent);
    // The conversation is still a tab; the file is a new one right after it.
    expect(names).toHaveLength(2);
    expect(names[1]).toContain("app.ts");
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    // A single click opens a preview: italic, replaced by the next one.
    expect(within(tabs[1]).getByText("app.ts")).toHaveClass("italic");
    // The file tab has no connection of its own to report as lost: the
    // status bar speaks of its session, which is connected.
    expect(screen.queryByText(en.shell.titleBar.reconnecting)).toBeNull();
  }, TEST_TIMEOUT);

  it("a file with mixed line endings reads as clean again once saved, and keeps its endings", async () => {
    const mixed = "first\r\nsecond\nthird\r\n";
    if (relay.files) relay.files.contents[FILE] = mixed;
    const user = userEvent.setup();
    renderApp();
    await user.click(await screen.findByRole("button", { name: en.shell.sidebar.newConversation }));
    await screen.findByLabelText(en.chat.composer.placeholder);
    chatSocket().emitMessage({ type: "cwd_state", cwd: ROOT, locked: false });
    await vi.waitFor(() => expect(screen.getByLabelText(en.panels.openFiles)).toBeEnabled(), SLOW);
    await user.click(screen.getByLabelText(en.panels.openFiles));
    await user.click(await screen.findByRole("button", { name: "src" }, SLOW));
    await user.click(await screen.findByRole("button", { name: "app.ts" }, SLOW));
    await vi.waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull(), SLOW);

    typeAtStart("zero");
    const fileTab = screen.getAllByRole("tab")[1];
    expect(await within(fileTab).findByLabelText(viewer.unsaved)).toBeInTheDocument();
    // Erasing the edit brings the document back to the file on disk: clean,
    // which only holds if the baseline splits lines the way the editor does.
    editorView().dispatch({ changes: { from: 0, to: 4 }, userEvent: "delete" });
    await vi.waitFor(() => expect(within(fileTab).queryByLabelText(viewer.unsaved)).toBeNull());

    typeAtStart("zero");
    await user.click(screen.getByRole("button", { name: viewer.save }));

    await vi.waitFor(() => expect(relay.fileWrites).toHaveLength(1));
    expect(relay.fileWrites[0].content).toBe(`zero${mixed}`);
    await vi.waitFor(() => expect(within(fileTab).queryByLabelText(viewer.unsaved)).toBeNull());
  }, TEST_TIMEOUT);

  it("an edit marks the tab unsaved and keeps it; saving sends the hash the file was read with", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);

    typeAtStart("// edited\n");
    const fileTab = screen.getAllByRole("tab")[1];
    expect(await within(fileTab).findByLabelText(viewer.unsaved)).toBeInTheDocument();
    // The first edit pins the preview — unsaved work is never the tab the
    // next click in the tree replaces.
    expect(within(fileTab).getByText("app.ts")).not.toHaveClass("italic");

    await user.click(screen.getByRole("button", { name: viewer.save }));

    await vi.waitFor(() => expect(relay.fileWrites).toHaveLength(1));
    expect(relay.fileWrites[0]).toEqual({ path: FILE, content: `// edited\n${ORIGINAL}`, baseSha256: fakeDigest(ORIGINAL) });
    await vi.waitFor(() => expect(within(fileTab).queryByLabelText(viewer.unsaved)).toBeNull());
  }, TEST_TIMEOUT);
});

describe("file tabs — changes made on disk by an agent", () => {
  it("with nothing unsaved, the change comes in live and the changed lines are highlighted", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);

    const updated = "export const answer = 42;\nexport const name = 'anywh';\n";
    relay.writeFileOnDisk(FILE, updated);

    await vi.waitFor(() => expect(editorText()).toBe(updated), SLOW);
    expect(document.querySelector(".cm-agent-change")).not.toBeNull();
    expect(screen.queryByText(viewer.changedOnDisk)).toBeNull();
    // The agent's change is not the person's to undo.
    undo(editorView());
    expect(editorText()).toBe(updated);
  }, TEST_TIMEOUT);

  it("the echo of our own save is not taken for a change", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);
    typeAtStart("// mine\n");
    await user.click(screen.getByRole("button", { name: viewer.save }));
    await vi.waitFor(() => expect(relay.fileWrites).toHaveLength(1));

    // The watch reports the write we just made.
    relay.writeFileOnDisk(FILE, `// mine\n${ORIGINAL}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(viewer.changedOnDisk)).toBeNull();
    expect(document.querySelector(".cm-agent-change")).toBeNull();
  }, TEST_TIMEOUT);

  it("with unsaved edits, the draft is kept and the person chooses: reload takes the disk's version", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);
    typeAtStart("// my draft\n");

    const agentVersion = "export const answer = 43;\n";
    relay.writeFileOnDisk(FILE, agentVersion);

    expect(await screen.findByText(viewer.changedOnDisk, undefined, SLOW)).toBeInTheDocument();
    expect(editorText()).toBe(`// my draft\n${ORIGINAL}`);
    // Saving blindly over it is not offered — only the explicit choices.
    expect(screen.getByRole("button", { name: viewer.save })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: viewer.reload }));
    await vi.waitFor(() => expect(editorText()).toBe(agentVersion), SLOW);
    // The discarded draft is gone for good: undo doesn't bring it back.
    undo(editorView());
    expect(editorText()).toBe(agentVersion);
    expect(screen.queryByText(viewer.changedOnDisk)).toBeNull();
    expect(within(screen.getAllByRole("tab")[1]).queryByLabelText(viewer.unsaved)).toBeNull();
  }, TEST_TIMEOUT);

  it("with unsaved edits, overwrite saves the draft over the disk's version on purpose", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);
    typeAtStart("// my draft\n");

    relay.writeFileOnDisk(FILE, "agent version\n");
    await user.click(await screen.findByRole("button", { name: viewer.overwrite }, SLOW));

    await vi.waitFor(() => expect(relay.files?.contents[FILE]).toBe(`// my draft\n${ORIGINAL}`));
    expect(relay.fileWrites[relay.fileWrites.length - 1].baseSha256).toBe(fakeDigest("agent version\n"));
    expect(screen.queryByText(viewer.changedOnDisk)).toBeNull();
  }, TEST_TIMEOUT);

  it("a save from a stale buffer is refused by the relay and turns into the same choice", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);
    typeAtStart("// my draft\n");
    // Changed on disk without the watch saying so (yet).
    if (relay.files) relay.files.contents[FILE] = "silently changed\n";

    await user.click(screen.getByRole("button", { name: viewer.save }));

    expect(await screen.findByText(viewer.changedOnDisk, undefined, SLOW)).toBeInTheDocument();
    expect(relay.files?.contents[FILE]).toBe("silently changed\n");
  }, TEST_TIMEOUT);
});

describe("file tabs — closing", () => {
  const closeLabel = en.chat.tabs.close.replace("{title}", "app.ts");

  it("a tab with nothing unsaved closes without asking", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);
    await user.click(screen.getByRole("button", { name: closeLabel }));
    await vi.waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
    expect(confirmMock).not.toHaveBeenCalled();
  }, TEST_TIMEOUT);

  it("a tab with unsaved edits asks first, and stays open when the person cancels", async () => {
    const user = userEvent.setup();
    renderApp();
    await openFileFromTree(user);
    typeAtStart("// unsaved\n");

    confirmMock.mockResolvedValueOnce(false);
    await user.click(screen.getByRole("button", { name: closeLabel }));
    await vi.waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    confirmMock.mockResolvedValueOnce(true);
    await user.click(screen.getByRole("button", { name: closeLabel }));
    await vi.waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
  }, TEST_TIMEOUT);
});

describe("files pane — the tree's view options", () => {
  it("hides dotfiles until \"Show dotfiles\" is checked in the pane's menu", async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(await screen.findByRole("button", { name: en.shell.sidebar.newConversation }));
    await screen.findByLabelText(en.chat.composer.placeholder);
    chatSocket().emitMessage({ type: "cwd_state", cwd: ROOT, locked: false });
    await vi.waitFor(() => expect(screen.getByLabelText(en.panels.openFiles)).toBeEnabled(), SLOW);
    await user.click(screen.getByLabelText(en.panels.openFiles));
    await screen.findByRole("button", { name: "README.md" }, SLOW);
    expect(screen.queryByRole("button", { name: ".env" })).toBeNull();
    // The pane is never maximized: its header has the menu and the close.
    expect(screen.queryByRole("button", { name: en.panels.maximize })).toBeNull();

    await user.click(screen.getByRole("button", { name: en.panels.files.moreActions }));
    await user.click(await within(document.body).findByRole("menuitemcheckbox", { name: en.panels.files.showDotfiles }));

    expect(await screen.findByRole("button", { name: ".env" }, SLOW)).toBeInTheDocument();
  }, TEST_TIMEOUT);
});

describe("file tabs — markdown", () => {
  it("opens in the editor with fenced code highlighted in its own language", async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(await screen.findByRole("button", { name: en.shell.sidebar.newConversation }));
    await screen.findByLabelText(en.chat.composer.placeholder);
    chatSocket().emitMessage({ type: "cwd_state", cwd: ROOT, locked: false });
    await vi.waitFor(() => expect(screen.getByLabelText(en.panels.openFiles)).toBeEnabled(), SLOW);
    await user.click(screen.getByLabelText(en.panels.openFiles));
    await user.click(await screen.findByRole("button", { name: "NOTES.md" }, SLOW));
    await vi.waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull(), SLOW);

    // (The block opens the file: happy-dom has no layout, so the editor only
    // draws its first lines.) A highlighted token is its own span; plain text would be a bare text
    // node in the line. The block's language loads on demand.
    await vi.waitFor(() => {
      const line = [...document.querySelectorAll(".cm-line")].find((el) => el.textContent === "const x = 1;");
      expect([...(line?.querySelectorAll("span") ?? [])].some((span) => span.textContent === "const")).toBe(true);
    }, SLOW);
  }, TEST_TIMEOUT);
});
