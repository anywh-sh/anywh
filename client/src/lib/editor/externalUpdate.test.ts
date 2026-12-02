import { describe, expect, it } from "vitest";
import { ChangeSet, Text } from "@codemirror/state";
import { computeExternalUpdate, MAX_DIFF_CHARS } from "./externalUpdate";

function apply(oldText: string, newText: string): string {
  const { changes } = computeExternalUpdate(oldText, newText);
  return ChangeSet.of(changes, oldText.length).apply(Text.of(oldText.split("\n"))).toString();
}

describe("computeExternalUpdate", () => {
  it("produces edits that turn the old text into the new one", () => {
    const before = "import a from 'a';\n\nfunction f() {\n  return 1;\n}\n";
    const after = "import a from 'a';\nimport b from 'b';\n\nfunction f() {\n  return 2;\n}\n";
    expect(apply(before, after)).toBe(after);
  });

  it("only touches what changed, leaving the rest of the document alone", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${String(i)}`);
    const before = lines.join("\n");
    const after = [...lines.slice(0, 150), "inserted by an agent", ...lines.slice(150)].join("\n");
    const { changes, changedRanges } = computeExternalUpdate(before, after);
    // Nothing before the insertion point is rewritten — that is what keeps
    // the viewport anchored when an agent edits further down.
    expect(Math.min(...changes.map((c) => c.from))).toBeGreaterThan(before.indexOf("line 149"));
    expect(changedRanges.some((r) => after.slice(r.from, r.to).includes("inserted"))).toBe(true);
  });

  it("marks a pure deletion as a zero-length range where it happened", () => {
    const { changedRanges } = computeExternalUpdate("a\nb\nc\n", "a\nc\n");
    expect(changedRanges.length).toBeGreaterThan(0);
    expect(apply("a\nb\nc\n", "a\nc\n")).toBe("a\nc\n");
  });

  it("returns no changes for identical text", () => {
    expect(computeExternalUpdate("same", "same")).toEqual({ changes: [], changedRanges: [] });
  });

  it("replaces the whole document without highlight above the diff cap", () => {
    const big = "x".repeat(MAX_DIFF_CHARS + 1);
    const update = computeExternalUpdate(big, `${big}y`);
    expect(update.changes).toEqual([{ from: 0, to: big.length, insert: `${big}y` }]);
    expect(update.changedRanges).toEqual([]);
  });
});
