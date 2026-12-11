import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { startRoomRelay } from "./fixtures/roomRelay.mjs";

// A large paste becomes a `.txt` attachment, and its chip opens the text for
// editing; closing the editor puts the edit on the relay. What only this tier
// proves: the real upload path end to end, and the dialog under the real
// webview.
//
// The driver cannot type into ProseMirror (composer.spec.js explains why), so
// the paste is a `ClipboardEvent` dispatched on the editor — `handlePaste`
// reads its `clipboardData`, which is all a real paste gives it. The edit is
// written into the textarea the way React sees a keystroke: through the
// native value setter, then an `input` event.
const PASTED = Array.from({ length: 14 }, (_, i) => `step ${String(i + 1)}: do the thing`).join("\n");
const EDITED = `${PASTED}\nstep 15: added in the editor`;
const CHIP = '[aria-label="View and edit step-1-do-the-thing.txt"]';

/** The files the relay saved, oldest first. */
function uploads(dir) {
  const folder = join(dir, "uploads");
  return readdirSync(folder)
    .map((name) => join(folder, name))
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
}

function uploadedTexts(dir) {
  return uploads(dir).map((path) => readFileSync(path, "utf8"));
}

/** What the fake agent was sent so far. */
function agentInput(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

describe("anywh pasted text attachment", () => {
  let stack;
  let previous;

  before(async () => {
    stack = await startRoomRelay();
    // Every spec file shares the app's data dir: what this one changes is put back.
    previous = await browser.execute(() => Object.fromEntries(Object.entries(localStorage)));
    await browser.execute((port) => {
      localStorage.setItem("anywh:profiles", JSON.stringify([{ id: "e2e-paste", label: "Paste relay", host: "127.0.0.1", relayPort: port }]));
      localStorage.removeItem("anywh:tabs");
      localStorage.removeItem("anywh:tab-layout");
      localStorage.removeItem("anywh:session-list-cache");
      window.location.reload();
    }, stack.port);
    const newSession = await $('[aria-label="New session"]');
    await newSession.waitForExist({ timeout: 30000 });
    await newSession.click();
    await $(".composer-prosemirror").waitForExist({ timeout: 15000 });
  });

  after(async () => {
    if (previous) {
      await browser.execute((saved) => {
        localStorage.clear();
        for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value);
        window.location.reload();
      }, previous);
      await $('[aria-label="New session"]').waitForExist({ timeout: 15000 });
    }
    await stack?.stop();
  });

  it("attaches a large paste as a file on the relay", async () => {
    await browser.execute((text) => {
      const editor = document.querySelector(".composer-prosemirror");
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, PASTED);
    await $(CHIP).waitForExist({ timeout: 15000 });
    await browser.waitUntil(() => uploadedTexts(stack.dir).length === 1, { timeout: 10000, timeoutMsg: "the paste never reached the relay" });
    expect(uploadedTexts(stack.dir)).toEqual([PASTED]);
  });

  it("opens the text from its chip and saves the edit when closed", async () => {
    await $(CHIP).click();
    const field = await $('[role="dialog"] textarea[aria-label="Pasted text"]');
    await field.waitForExist({ timeout: 10000 });
    await expect(field).toHaveValue(PASTED);

    await browser.execute((text) => {
      const textarea = document.querySelector('[role="dialog"] textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }, EDITED);
    await browser.keys("Escape");
    await $('[role="dialog"]').waitForExist({ timeout: 10000, reverse: true });

    await browser.waitUntil(() => uploadedTexts(stack.dir).length === 2, { timeout: 10000, timeoutMsg: "the edit never reached the relay" });
    expect(uploadedTexts(stack.dir).at(-1)).toBe(EDITED);
  });

  it("reopens with the edit, and closing unchanged uploads nothing", async () => {
    await $(CHIP).click();
    const field = await $('[role="dialog"] textarea[aria-label="Pasted text"]');
    await field.waitForExist({ timeout: 10000 });
    await expect(field).toHaveValue(EDITED);
    await browser.keys("Escape");
    await $('[role="dialog"]').waitForExist({ timeout: 10000, reverse: true });
    // Give a stray upload the time it would take to land.
    await browser.pause(1000);
    expect(uploadedTexts(stack.dir)).toHaveLength(2);
  });

  it("sends the message pointing at the edited file, not the pasted one", async () => {
    const [pastedFile, editedFile] = uploads(stack.dir).map((path) => basename(path));
    const send = await $('[aria-label="Send"]');
    await send.waitForEnabled({ timeout: 15000 });
    await send.click();
    await browser.waitUntil(() => agentInput(stack.agentInput).includes(editedFile), {
      timeout: 15000,
      timeoutMsg: "the sent message never referenced the edited file",
    });
    expect(agentInput(stack.agentInput).includes(pastedFile)).toBe(false);
  });
});
