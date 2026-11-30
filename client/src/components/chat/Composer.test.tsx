import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Composer } from "./Composer";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LocaleProvider, LOCALE_STORAGE_KEY, useLocale } from "@/i18n";
import { en } from "@/i18n/en";
import { ptBr } from "@/i18n/pt-br";
import { getHostInfo } from "@/lib/relay/filesClient";
import type { PendingAttachment } from "@/hooks/media/useImageUpload";
import { LARGE_PASTE_MIN_CHARS, LARGE_PASTE_MIN_LINES } from "@/lib/composer/largePaste";
import type { Profile } from "@/lib/profiles/profiles";
import type { ContextUsage, ModelCatalog } from "@/lib/relay/relay-types";
import type { BotMention, MentionTarget } from "@/lib/composer/mentions";

// AgentPickerButton (mounted inside Composer) fetches /host-info — mocked
// here the same way FileTree.test.tsx does, so this suite stays about the
// composer's language switch, not a real network call.
vi.mock("@/lib/relay/filesClient", () => ({
  getHostInfo: vi.fn(),
}));

const profile: Profile = { id: "p1", label: "Perfil", host: "localhost", relayPort: 4317 };

beforeEach(() => {
  vi.mocked(getHostInfo).mockResolvedValue({ hostname: "host", platform: "linux", editor: null });
  localStorage.clear();
  // The provider resolves its first locale from `navigator.languages`, which
  // differs between machines — pinned so the "before" half of the assertion
  // is English wherever this runs.
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
});

afterEach(() => cleanup());

const CLAUDE_CATALOG: ModelCatalog = { options: [{ id: "sonnet", label: "Sonnet 5.5" }], defaultId: "sonnet" };

/** A language switch with no Settings dialog in the way — what's under test
 * is the composer's reaction to it, not the picker that triggers it. */
function Harness({
  agentId = "claude",
  modelCatalog = CLAUDE_CATALOG,
  contextUsage = null,
  onSend = vi.fn(),
  onAddFiles = vi.fn(),
  uploadingImage = false,
  sendBlockedReason,
  onBlockedSend,
  mentionTargets,
}: {
  mentionTargets?: readonly MentionTarget[];
  agentId?: string;
  modelCatalog?: ModelCatalog | null;
  contextUsage?: ContextUsage | null;
  onSend?: (text: string, images: PendingAttachment[], mention?: BotMention) => void;
  onAddFiles?: (files: FileList | File[]) => void | Promise<File[]>;
  uploadingImage?: boolean;
  sendBlockedReason?: string;
  onBlockedSend?: () => void;
}) {
  const { setLocale } = useLocale();
  // The app mounts one at the root (`main.tsx`); the held send button needs it.
  return (
    <TooltipProvider>
      <button type="button" onClick={() => setLocale("pt-BR")}>
        switch
      </button>
      <Composer
        profile={profile}
        onSend={onSend}
        mentionTargets={mentionTargets}
        turnInFlight={false}
        onStop={vi.fn()}
        pendingImages={[]}
        uploadingImage={uploadingImage}
        sendBlockedReason={sendBlockedReason}
        onBlockedSend={onBlockedSend}
        onAddFiles={onAddFiles}
        onRemoveImage={vi.fn()}
        agentId={agentId}
        onChangeAgent={vi.fn()}
        permissionMode="default"
        permissionModes={[
          { id: "default", pausesForApproval: true },
          { id: "acceptEdits", pausesForApproval: true },
          { id: "plan", pausesForApproval: true },
          { id: "bypassPermissions", pausesForApproval: false },
        ]}
        onChangePermissionMode={vi.fn()}
        model={null}
        effort={null}
        onChangeEffort={vi.fn()}
        modelCatalog={modelCatalog}
        onChangeModel={vi.fn()}
        modelLocked={false}
        contextUsage={contextUsage}
        onRequestContextBreakdown={vi.fn()}
        compactBoundary={null}
        suggestion={null}
      />
    </TooltipProvider>
  );
}

const BOTS: MentionTarget[] = [
  { profileId: "work", profileLabel: "Work", botId: "rev", name: "Eletrip revisor", mascot: { character: "bip", tone: "sand" } },
  { profileId: "home", profileLabel: "Home", botId: "rel", name: "Release", mascot: { character: "chip", tone: "rose" } },
];

describe("Composer @mention", () => {
  it("@ lists the bots of every profile, filters as you type, and Enter picks instead of sending", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} mentionTargets={BOTS} />
      </LocaleProvider>,
    );
    const field = screen.getByLabelText(en.chat.composer.placeholder);
    await user.click(field);
    await user.keyboard("look @");
    expect(await screen.findByTestId("mention-menu")).toHaveTextContent("Eletrip revisorWork");
    expect(screen.getByTestId("mention-menu")).toHaveTextContent("ReleaseHome");
    await user.keyboard("rel");
    expect(screen.getByTestId("mention-menu")).not.toHaveTextContent("Eletrip revisor");
    await user.keyboard("{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    expect(field).toHaveTextContent("look @Release");
    expect(screen.queryByTestId("mention-menu")).not.toBeInTheDocument();
  });

  it("sends the person's words with the bot picked, the @name cut out", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} mentionTargets={BOTS} />
      </LocaleProvider>,
    );
    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    await user.keyboard("@elet{ArrowDown}{ArrowUp}{Enter}review the Android gaps{Enter}");
    expect(onSend).toHaveBeenCalledExactlyOnceWith("review the Android gaps", [], { profileId: "work", botId: "rev", name: "Eletrip revisor" });
  });

  it("an edited-away @name is a plain message, and with no bots @ is only text", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const { unmount } = render(
      <LocaleProvider>
        <Harness onSend={onSend} mentionTargets={BOTS} />
      </LocaleProvider>,
    );
    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    await user.keyboard("@rel{Enter}{Backspace}{Backspace}x go{Enter}");
    expect(onSend).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("go"), []);
    unmount();

    const plain = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={plain} />
      </LocaleProvider>,
    );
    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    await user.keyboard("@rel hello{Enter}");
    expect(screen.queryByTestId("mention-menu")).not.toBeInTheDocument();
    expect(plain).toHaveBeenCalledExactlyOnceWith("@rel hello", []);
  });
});

describe("Composer @mention pick", () => {
  it("a bot picked and then erased is not the target of a name typed by hand later", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} mentionTargets={BOTS} />
      </LocaleProvider>,
    );
    const field = screen.getByLabelText(en.chat.composer.placeholder);
    await user.click(field);
    await user.keyboard("@rel{Enter}");
    await user.keyboard("{Control>}a{/Control}{Backspace}");
    await user.keyboard("@Release do it{Enter}");
    expect(onSend).toHaveBeenCalledExactlyOnceWith("@Release do it", []);
  });
});

describe("Composer", () => {
  it("with sending blocked, the text can be typed but not sent, and the button says why", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onBlockedSend = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} sendBlockedReason="Connect Claude Code to send messages" onBlockedSend={onBlockedSend} />
      </LocaleProvider>,
    );
    const field = screen.getByLabelText(en.chat.composer.placeholder);
    expect(field).toHaveAttribute("contenteditable", "true");
    await user.click(field);
    await user.keyboard("hello{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    // The blocked send is the cue to check the login again.
    expect(onBlockedSend).toHaveBeenCalledOnce();
    expect(field).toHaveTextContent("hello");
    const send = screen.getByRole("button", { name: "Connect Claude Code to send messages" });
    expect(send).toBeDisabled();
    await user.hover(send.parentElement!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Connect Claude Code to send messages");
    expect(screen.getByRole("button", { name: /Sonnet 5\.5/ })).toBeEnabled();
  });

  it("holds the send while an attachment is still uploading, then lets it through", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const { rerender } = render(
      <LocaleProvider>
        <Harness onSend={onSend} uploadingImage />
      </LocaleProvider>,
    );

    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    await user.keyboard("look at this{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    // Held, and saying why: the button names the wait, and the attachments
    // row shows the file on its way.
    expect(screen.getByRole("button", { name: en.chat.composer.sendWaitingForUpload })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(en.chat.composer.attachmentUploading);
    await user.hover(screen.getByRole("button", { name: en.chat.composer.sendWaitingForUpload }).parentElement!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(en.chat.composer.sendWaitingForUpload);

    rerender(
      <LocaleProvider>
        <Harness onSend={onSend} uploadingImage={false} />
      </LocaleProvider>,
    );
    expect(screen.getByRole("button", { name: en.common.send })).toBeEnabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith("look at this", []);
  });

  it("pastes text with its spacing intact, even when the clipboard also offers HTML", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} />
      </LocaleProvider>,
    );

    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    const clipboard = new DataTransfer();
    // The HTML a browser would offer for the same copy, whose parse collapses
    // the indentation and turns each line into a paragraph.
    clipboard.setData("text/html", "<div>if (x) {</div><div>&nbsp;&nbsp;run();</div><div></div><div>}</div>");
    clipboard.setData("text/plain", "  if (x) {\r\n    run();\n\n\n}\n");
    await user.paste(clipboard);
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith("  if (x) {\n    run();\n\n\n}", []);
  });

  it("turns a large paste into a named .txt attachment instead of inline text", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onAddFiles = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} onAddFiles={onAddFiles} />
      </LocaleProvider>,
    );

    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    const big = Array.from({ length: LARGE_PASTE_MIN_LINES }, (_, i) => `- step ${String(i + 1)}`).join("\n");
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", big);
    await user.paste(clipboard);

    expect(onAddFiles).toHaveBeenCalledOnce();
    const [files] = onAddFiles.mock.calls[0] as [File[]];
    expect(files.map((file) => file.name)).toEqual(["step-1.txt"]);
    expect(await files[0].text()).toBe(big);
    // Nothing landed in the field: sending now is an empty message.
    await user.keyboard("{Enter}");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("replaces the selection with the attachment, like an inline paste would", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} onAddFiles={vi.fn()} />
      </LocaleProvider>,
    );

    const field = screen.getByLabelText(en.chat.composer.placeholder);
    await user.click(field);
    await user.keyboard("old draft");
    await user.keyboard("{Control>}a{/Control}");
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", "x ".repeat(LARGE_PASTE_MIN_CHARS));
    await user.paste(clipboard);

    // The old draft is gone from the field, not just unsent.
    expect(field.textContent).toBe("");
    await user.keyboard("{Enter}");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends a large whitespace-free blob to an attachment too", async () => {
    const user = userEvent.setup();
    const onAddFiles = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={vi.fn()} onAddFiles={onAddFiles} />
      </LocaleProvider>,
    );

    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", "A".repeat(LARGE_PASTE_MIN_CHARS));
    await user.paste(clipboard);

    expect(onAddFiles).toHaveBeenCalledOnce();
  });

  it("puts the text back inline when the attachment could not be added", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onAddFiles = vi.fn((files: FileList | File[]) => Promise.resolve(Array.from(files)));
    render(
      <LocaleProvider>
        <Harness onSend={onSend} onAddFiles={onAddFiles} />
      </LocaleProvider>,
    );

    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    const big = "word ".repeat(LARGE_PASTE_MIN_CHARS / 4);
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", big);
    await user.paste(clipboard);
    await user.keyboard("{Enter}");

    expect(onSend).toHaveBeenCalledWith(big.trim(), []);
  });

  it("keeps a paste just under the bounds inline", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onAddFiles = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} onAddFiles={onAddFiles} />
      </LocaleProvider>,
    );

    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    const small = "a b ".repeat(Math.floor((LARGE_PASTE_MIN_CHARS - 1) / 4));
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", small);
    await user.paste(clipboard);
    await user.keyboard("{Enter}");

    expect(onAddFiles).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith(small.trim(), []);
  });

  it("still links a URL inside pasted text", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(
      <LocaleProvider>
        <Harness onSend={onSend} />
      </LocaleProvider>,
    );

    await user.click(screen.getByLabelText(en.chat.composer.placeholder));
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", "see https://example.com/a now\nok");
    await user.paste(clipboard);
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith("see [https://example.com/a](https://example.com/a) now\nok", []);
  });

  it("follows a language switch even though the editor is never recreated", async () => {
    const user = userEvent.setup();
    render(
      <LocaleProvider>
        <Harness />
      </LocaleProvider>,
    );

    expect(screen.getByLabelText(en.chat.composer.placeholder)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.common.send })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "switch" }));

    // Tiptap builds the editor once, and both of these were captured at that
    // moment — without the effect that refreshes them, the field would keep
    // announcing itself in the language the app started in.
    expect(screen.getByLabelText(ptBr.chat.composer.placeholder)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: ptBr.common.send })).toBeInTheDocument();
  });

  it("redraws the placeholder decoration, which only a transaction recomputes", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <LocaleProvider>
        <Harness />
      </LocaleProvider>,
    );

    await user.click(screen.getByRole("button", { name: "switch" }));

    const paragraph = container.querySelector(".ProseMirror p");
    expect(paragraph).toHaveAttribute("data-placeholder", ptBr.chat.composer.placeholderTask);
  });

  // The picker used to be gated on `agentId === "claude"` — the catalog is
  // now what decides, whichever agent it belongs to.
  it("offers the model picker for any agent whose catalog is known, and hides it when there is none", () => {
    const codexCatalog: ModelCatalog = { options: [{ id: "gpt-5.5", label: "GPT-5.5" }], defaultId: "gpt-5.5" };
    const { rerender } = render(
      <LocaleProvider>
        <Harness agentId="codex" modelCatalog={codexCatalog} />
      </LocaleProvider>,
    );
    expect(screen.getByRole("button", { name: /GPT-5.5/ })).toBeInTheDocument();

    rerender(
      <LocaleProvider>
        <Harness agentId="codex" modelCatalog={null} />
      </LocaleProvider>,
    );
    expect(screen.queryByRole("button", { name: /GPT-5.5/ })).not.toBeInTheDocument();
  });

  it("shows the context chip as a ring only, and send as an arrow-only button", () => {
    render(
      <LocaleProvider>
        <Harness contextUsage={{ model: "claude-opus-5", contextWindowSize: 200_000, usedTokens: 128_000 }} />
      </LocaleProvider>,
    );

    const chip = screen.getByRole("button", { name: en.chat.composer.context.ariaLabel.replace("{percent}", "64") });
    expect(chip.textContent).not.toContain("k/");
    expect(screen.getByRole("button", { name: en.common.send })).toHaveTextContent("");
  });
});
