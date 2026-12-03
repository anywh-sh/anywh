import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The plane's frame is cut where a side panel begins (the dock's, a room's),
// and that cut follows the panel's width on every frame of a resize drag. Done
// with a mask, WebKit re-rasterized a layer the size of the plane each frame:
// measured in the real webview, a third of every frame went to it and the
// right panel's resize visibly lagged where the left sidebar's didn't. The
// cut is geometry (the frame's right edge moved in) and must stay that way.

function frameRules(path: string): { selector: string; body: string }[] {
  const css = readFileSync(resolve(process.cwd(), path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selector, body]) => ({ selector: selector.trim(), body }))
    .filter((rule) => rule.selector.includes("[data-plane-frame]"));
}

describe("the plane frame's cut", () => {
  for (const path of ["src/index.css", "src/components/sala/sala.css"]) {
    it(`is geometry, never a mask, in ${path}`, () => {
      const rules = frameRules(path);
      expect(rules.length).toBeGreaterThan(0);
      for (const rule of rules) {
        expect({ selector: rule.selector, mask: /mask/.test(rule.body) }).toEqual({ selector: rule.selector, mask: false });
        expect(rule.body).toMatch(/right:\s*calc\(0\.5rem \+/);
      }
    });
  }
});
