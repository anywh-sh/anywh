import { describe, expect, it } from "vitest";
import { fileKind } from "@/lib/files/fileIcon";

describe("fileKind", () => {
  it("reads the kind from the extension, case-insensitively", () => {
    expect(fileKind("App.TSX")).toBe("code");
    expect(fileKind("main.rs")).toBe("code");
    expect(fileKind("tsconfig.json")).toBe("json");
    expect(fileKind("ci.yml")).toBe("config");
    expect(fileKind("notes.md")).toBe("text");
    expect(fileKind("logo.svg")).toBe("image");
    expect(fileKind("data.csv")).toBe("spreadsheet");
    expect(fileKind("deploy.sh")).toBe("shell");
    expect(fileKind("release.tar.gz")).toBe("archive");
  });

  it("knows the names that say more than their extension", () => {
    expect(fileKind("package-lock.json")).toBe("lock");
    expect(fileKind("Cargo.lock")).toBe("lock");
    expect(fileKind("Dockerfile")).toBe("config");
    expect(fileKind(".gitignore")).toBe("config");
    expect(fileKind(".env")).toBe("config");
    expect(fileKind(".env.production")).toBe("config");
    expect(fileKind("LICENSE")).toBe("text");
  });

  it("falls back to a plain file for what it doesn't know", () => {
    expect(fileKind("mystery.xyz")).toBe("file");
    expect(fileKind("binary")).toBe("file");
    // A dotfile is a name, not an extension.
    expect(fileKind(".unknownrc")).toBe("file");
  });
});
