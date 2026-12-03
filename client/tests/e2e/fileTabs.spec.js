import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRoomRelay } from "./fixtures/roomRelay.mjs";

// A file opened from the side panel's tree as a tab of its own, in the real
// Tauri window against a real relay: the tree lists the session's folder, a
// click opens the file in CodeMirror next to the conversation, and a change
// written to disk (what an agent does) arrives live with its lines
// highlighted. The webview's real layout is what this tier adds over the UI
// tests: the editor measuring itself, the theme's variables resolving.
//
// This driver cannot type into a `contenteditable` (composer.spec.js), so
// editing and saving are proven in client/tests/ui/fileTabs.test.tsx and the
// relay's own tests, not here.
const SHOTS = process.env.ANYWH_E2E_SCREENSHOTS;

async function shot(name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await browser.saveScreenshot(join(SHOTS, `${name}.png`));
}

const SESSION = "e2e-file-tabs";
const PROFILE = "e2e-files";

const APP_TS = `import { readFile } from "node:fs/promises";

// Loads the settings file, falling back to defaults.
export async function loadSettings(path: string): Promise<Settings> {
  const raw = await readFile(path, "utf-8");
  return { ...DEFAULTS, ...JSON.parse(raw) };
}

export const DEFAULTS = { theme: "dark", fontSize: 13 };
`;

const README = [
  "# Project",
  "",
  "A small project to try the **file tabs** on, with `inline code` and a [link](https://anywh.sh).",
  "",
  "## Usage",
  "",
  "- one",
  "- two",
  "",
  "> A quote, read as an aside.",
  "",
  "```ts",
  'import { loadSettings } from "./app";',
  "const settings = await loadSettings(\"settings.json\");",
  "```",
  "",
].join("\n");

describe("file tabs", () => {
  let stack;
  let project;
  let previous;

  before(async () => {
    stack = await startRoomRelay();
    project = join(stack.dir, "project");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "app.ts"), APP_TS);
    writeFileSync(join(project, "README.md"), README);

    previous = await browser.execute(() => Object.fromEntries(Object.entries(localStorage)));
    await browser.setWindowSize(1440, 900);

    // The session's folder is set the way the app sets it: `set_cwd` on the
    // session's socket, acknowledged by `cwd_state`.
    const set = await browser.executeAsync(
      (port, id, folder, done) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/?session=${id}`);
        let sent = false;
        ws.onmessage = (event) => {
          const data = JSON.parse(event.data);
          if (data.type === "caught_up" && !sent) {
            sent = true;
            ws.send(JSON.stringify({ type: "set_cwd", path: folder }));
          }
          if (data.type === "cwd_state" && data.cwd === folder) {
            ws.close();
            done(true);
          }
        };
        ws.onerror = () => done(false);
      },
      stack.port,
      SESSION,
      project,
    );
    if (!set) throw new Error("could not set the session's folder");

    await browser.execute(
      (port, profileId, sessionId) => {
        localStorage.setItem("anywh:profiles", JSON.stringify([{ id: profileId, label: "Files relay", host: "127.0.0.1", relayPort: port }]));
        localStorage.setItem("anywh:last-profile", profileId);
        localStorage.setItem("anywh:tabs", JSON.stringify([{ id: sessionId, profileId, title: "Settings loader" }]));
        localStorage.setItem("anywh:active-tab", sessionId);
        localStorage.setItem("anywh:right-panel-open", "true");
        localStorage.removeItem("anywh:tab-layout");
        localStorage.removeItem("anywh:session-dock");
        localStorage.removeItem("anywh:file-tabs");
        localStorage.removeItem("anywh:session-list-cache");
        localStorage.removeItem("anywh:locale");
        window.location.reload();
      },
      stack.port,
      PROFILE,
      SESSION,
    );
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

  it("opens a file picked in the tree as a tab next to the conversation, in the editor", async () => {
    const filesToggle = await $('[aria-label="Open files"]');
    await filesToggle.waitForExist({ timeout: 30000 });
    await browser.waitUntil(() => filesToggle.isEnabled(), { timeout: 30000, timeoutMsg: "the files toggle never enabled" });
    await filesToggle.click();

    const folder = await $('//button[normalize-space(.)="src"]');
    await folder.waitForExist({ timeout: 20000 });
    await folder.click();
    const file = await $('//button[normalize-space(.)="app.ts"]');
    await file.waitForExist({ timeout: 20000 });
    await file.click();

    const content = await $(".cm-content");
    await content.waitForExist({ timeout: 20000 });
    await browser.waitUntil(async () => (await content.getText()).includes("loadSettings"), { timeout: 15000, timeoutMsg: "the file never loaded" });

    // This WebdriverIO's element array wraps `map` in a promise of its own,
    // so the titles are read one by one instead.
    const titles = [];
    for (const tab of await $$('[role="tab"]')) titles.push(await tab.getText());
    await expect(titles.length).toBe(2);
    await expect(titles[1]).toContain("app.ts");
    // Highlighted by the theme: a keyword span with a resolved colour.
    const highlighted = await browser.execute(() => {
      const span = [...document.querySelectorAll(".cm-content span")].find((node) => node.textContent === "export");
      return span ? getComputedStyle(span).color : null;
    });
    await expect(highlighted).not.toBe(null);
    await shot("file-tabs-01-editor");
  });

  it("takes in a change written to disk live, with the changed lines highlighted", async () => {
    writeFileSync(join(project, "src", "app.ts"), APP_TS.replace('fontSize: 13', 'fontSize: 14, lineHeight: 1.6'));
    const content = await $(".cm-content");
    await browser.waitUntil(async () => (await content.getText()).includes("lineHeight"), { timeout: 15000, timeoutMsg: "the change never arrived" });
    await expect(await $(".cm-agent-change").isExisting()).toBe(true);
    await shot("file-tabs-02-agent-change");
  });

  it("opens markdown in the editor, with the formatted view one click away", async () => {
    const readme = await $('//button[normalize-space(.)="README.md"]');
    await readme.waitForExist({ timeout: 20000 });
    await readme.click();
    const content = await $(".cm-content");
    await browser.waitUntil(async () => (await content.getText()).includes("# Project"), { timeout: 15000, timeoutMsg: "the markdown source never loaded" });
    // A single click replaced the preview: still two tabs.
    await expect((await $$('[role="tab"]')).length).toBe(2);
    await shot("file-tabs-03-markdown-source");

    await $('[aria-label="View formatted"]').click();
    await $('//h1[normalize-space(.)="Project"]').waitForExist({ timeout: 20000 });
    await shot("file-tabs-04-markdown-formatted");
  });
});
