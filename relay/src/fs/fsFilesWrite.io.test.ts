import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_TEXT_BYTES, readFileForViewer, sha256Hex, writeTextFile } from "./fsFiles.js";

// Boundary tier: a real tmpdir per test. Covers the editor's save contract —
// the hash `readFileForViewer` hands out is exactly what `writeTextFile`
// checks against, so a save from a stale buffer can never erase what an
// agent wrote in the meantime.

function withTempDir(run: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "anywh-fswrite-test-")));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readHash(dir: string, file: string): string {
  const result = readFileForViewer(dir, file);
  assert.ok(result.ok && result.kind === "text" && result.sha256 !== undefined);
  return result.sha256;
}

test("readFileForViewer: sha256 is the hash of the file's bytes", () => {
  withTempDir((dir) => {
    const file = join(dir, "a.ts");
    writeFileSync(file, "const a = 1;\n");
    assert.equal(readHash(dir, file), sha256Hex("const a = 1;\n"));
  });
});

test("readFileForViewer: a truncated file gets no hash — it can't be saved, and hashing it whole would stall the relay", () => {
  withTempDir((dir) => {
    const file = join(dir, "big.txt");
    writeFileSync(file, Buffer.alloc(MAX_TEXT_BYTES + 1024, "b"));
    const result = readFileForViewer(dir, file);
    assert.ok(result.ok && result.kind === "text");
    assert.equal(result.truncated, true);
    assert.equal(result.sha256, undefined);
  });
});

test("readFileForViewer: a text file that isn't UTF-8 is not editable, so a save can't corrupt it", () => {
  withTempDir((dir) => {
    const file = join(dir, "latin1.txt");
    // "café" in Latin-1: 0xE9 is not valid UTF-8 on its own.
    writeFileSync(file, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const result = readFileForViewer(dir, file);
    assert.ok(result.ok && result.kind === "text");
    assert.equal(result.sha256, undefined);
    assert.equal(result.notEditable, "encoding");

    const write = writeTextFile(dir, file, "cafe\n", sha256Hex(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])));
    assert.equal(!write.ok && write.error, "not_editable");
    assert.deepEqual([...readFileSync(file)], [0x63, 0x61, 0x66, 0xe9, 0x0a]);
  });
});

test("writeTextFile: saves when the base hash matches, in place, and returns the new hash", () => {
  withTempDir((dir) => {
    const file = join(dir, "notes.md");
    writeFileSync(file, "old\n");
    const inodeBefore = statSync(file).ino;

    const result = writeTextFile(dir, file, "new content ✓\n", readHash(dir, file));
    assert.ok(result.ok);
    assert.equal(readFileSync(file, "utf-8"), "new content ✓\n");
    assert.equal(result.sha256, sha256Hex("new content ✓\n"));
    assert.equal(result.size, Buffer.byteLength("new content ✓\n"));
    // Same inode: the per-path file watch keeps working after a save.
    assert.equal(statSync(file).ino, inodeBefore);
    // The returned hash is what the next read hands out — a save's own watch
    // echo is recognizable by it.
    assert.equal(readHash(dir, file), result.sha256);
  });
});

test("writeTextFile: a stale base hash is a conflict carrying the disk's hash, and nothing is written", () => {
  withTempDir((dir) => {
    const file = join(dir, "a.ts");
    writeFileSync(file, "v1\n");
    const stale = readHash(dir, file);
    writeFileSync(file, "v2 written by an agent\n");

    const result = writeTextFile(dir, file, "my edit\n", stale);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error, "conflict");
    assert.equal(result.sha256, sha256Hex("v2 written by an agent\n"));
    assert.equal(readFileSync(file, "utf-8"), "v2 written by an agent\n");

    // Overwriting on purpose: retry with the hash the conflict returned.
    const forced = writeTextFile(dir, file, "my edit\n", result.sha256 ?? "");
    assert.ok(forced.ok);
    assert.equal(readFileSync(file, "utf-8"), "my edit\n");
  });
});

test("writeTextFile: refuses what it must not touch", () => {
  withTempDir((dir) => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "anywh-fswrite-outside-")));
    try {
      const outsideFile = join(outside, "x.txt");
      writeFileSync(outsideFile, "x");
      const outsideResult = writeTextFile(dir, outsideFile, "y", sha256Hex("x"));
      assert.equal(!outsideResult.ok && outsideResult.error, "outside_root");
      assert.equal(readFileSync(outsideFile, "utf-8"), "x");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }

    mkdirSync(join(dir, "sub"));
    const dirResult = writeTextFile(dir, join(dir, "sub"), "y", "");
    assert.equal(!dirResult.ok && dirResult.error, "is_directory");

    const missing = writeTextFile(dir, join(dir, "missing.txt"), "y", "");
    assert.equal(!missing.ok && missing.error, "not_found");

    const binary = join(dir, "blob.bin");
    writeFileSync(binary, Buffer.from([1, 0, 2, 3]));
    const binaryResult = writeTextFile(dir, binary, "y", sha256Hex(Buffer.from([1, 0, 2, 3])));
    assert.equal(!binaryResult.ok && binaryResult.error, "not_editable");

    const big = join(dir, "big.txt");
    writeFileSync(big, Buffer.alloc(MAX_TEXT_BYTES + 1, "a"));
    const bigResult = writeTextFile(dir, big, "y", "");
    assert.equal(!bigResult.ok && bigResult.error, "not_editable");

    const small = join(dir, "small.txt");
    writeFileSync(small, "s");
    const tooLarge = writeTextFile(dir, small, "a".repeat(MAX_TEXT_BYTES + 1), sha256Hex("s"));
    assert.equal(!tooLarge.ok && tooLarge.error, "too_large");
    assert.equal(readFileSync(small, "utf-8"), "s");
  });
});
