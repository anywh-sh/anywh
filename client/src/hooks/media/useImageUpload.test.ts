import { cleanup, renderHook } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useImageUpload } from "@/hooks/media/useImageUpload";
import type { Profile } from "@/lib/profiles/profiles";

const profile: Profile = { id: "p", label: "P", host: "127.0.0.1", relayPort: 7777 };

// Only the network edge is faked: each `/upload` waits until the test
// answers it, so the order uploads finish in is the test's to choose.
let answers: ((path: string) => void)[] = [];
let failures: (() => void)[] = [];

beforeEach(() => {
  answers = [];
  failures = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answers.push((path) => resolve(new Response(JSON.stringify({ path }), { status: 200 })));
          failures.push(() => resolve(new Response("boom", { status: 500 })));
        }),
    ),
  );
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => {} }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const png = (name: string) => new File([new Uint8Array([1])], name, { type: "image/png" });

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("useImageUpload", () => {
  it("stays uploading until the last file of overlapping batches lands", async () => {
    const { result } = renderHook(() => useImageUpload(profile, vi.fn()));

    let first!: Promise<File[]>;
    let second!: Promise<File[]>;
    act(() => {
      first = result.current.addFiles([png("a.png")]);
    });
    act(() => {
      second = result.current.addFiles([png("b.png")]);
    });
    await flush();
    expect(result.current.entries.map((entry) => entry.status)).toEqual(["uploading", "uploading"]);

    await act(async () => {
      answers[0]("/up/a.png");
      await first;
    });
    // The first batch finishing must not re-enable send while `b` is in flight.
    expect(result.current.uploading).toBe(true);
    expect(result.current.pending.map((item) => item.path)).toEqual(["/up/a.png"]);

    await act(async () => {
      answers[1]("/up/b.png");
      await second;
    });
    expect(result.current.uploading).toBe(false);
    expect(result.current.pending.map((item) => item.path)).toEqual(["/up/a.png", "/up/b.png"]);
  });

  it("keeps the order files were picked in, not the order they finished in", async () => {
    const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
    let first!: Promise<File[]>;
    let second!: Promise<File[]>;
    act(() => {
      first = result.current.addFiles([png("a.png")]);
      second = result.current.addFiles([png("b.png")]);
    });
    await flush();
    await act(async () => {
      answers[1]("/up/b.png");
      await second;
      answers[0]("/up/a.png");
      await first;
    });
    expect(result.current.pending.map((item) => item.path)).toEqual(["/up/a.png", "/up/b.png"]);
  });

  it("drops a failed file's entry and reports it", async () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useImageUpload(profile, onError));
    let done!: Promise<File[]>;
    act(() => {
      done = result.current.addFiles([png("a.png")]);
    });
    await flush();
    await act(async () => {
      failures[0]();
      await done;
    });
    expect(result.current.entries).toEqual([]);
    expect(result.current.uploading).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("clearing after a send keeps files still uploading", async () => {
    const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
    let first!: Promise<File[]>;
    act(() => {
      first = result.current.addFiles([png("a.png")]);
    });
    await flush();
    await act(async () => {
      answers[0]("/up/a.png");
      await first;
    });
    act(() => {
      void result.current.addFiles([png("b.png")]);
    });
    await flush();
    act(() => result.current.clearWithoutRevoke());
    expect(result.current.pending).toEqual([]);
    expect(result.current.entries.map((entry) => entry.name)).toEqual(["b.png"]);
  });

  describe("pasted text", () => {
    // Every `/upload` body, in order — what the relay's file would hold.
    function uploadedTexts(): string[] {
      const calls = vi.mocked(fetch).mock.calls as [string, RequestInit][];
      return calls.map(([, init]) => new TextDecoder().decode(init.body as ArrayBuffer));
    }

    async function attachPasted(result: { current: ReturnType<typeof useImageUpload> }, text = "first text") {
      let done!: Promise<boolean>;
      act(() => {
        done = result.current.addPastedText("notes.txt", text);
      });
      await flush();
      let attached = false;
      await act(async () => {
        answers[0]("/up/notes-1.txt");
        attached = await done;
      });
      const id = result.current.pending[0].id!;
      return { id, attached };
    }

    it("attaches a paste as an editable .txt that keeps its text", async () => {
      const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
      const { id, attached } = await attachPasted(result);
      expect(attached).toBe(true);
      expect(result.current.pending).toEqual([
        expect.objectContaining({ kind: "file", name: "notes.txt", path: "/up/notes-1.txt", editable: true }),
      ]);
      expect(result.current.pastedTextOf(id)).toBe("first text");
      expect(uploadedTexts()).toEqual(["first text"]);
    });

    it("resolves false and drops the entry when the paste's upload fails", async () => {
      const onError = vi.fn();
      const { result } = renderHook(() => useImageUpload(profile, onError));
      let done!: Promise<boolean>;
      act(() => {
        done = result.current.addPastedText("notes.txt", "text");
      });
      await flush();
      let attached = true;
      await act(async () => {
        failures[0]();
        attached = await done;
      });
      expect(attached).toBe(false);
      expect(result.current.entries).toEqual([]);
      expect(onError).toHaveBeenCalledOnce();
    });

    it("re-uploads an edit and points the attachment at the new file", async () => {
      const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
      const { id } = await attachPasted(result);
      let done!: Promise<void>;
      act(() => {
        done = result.current.replacePastedText(id, "edited text");
      });
      await flush();
      // Send waits for it like for any upload.
      expect(result.current.uploading).toBe(true);
      expect(result.current.pending[0].syncState).toBe("syncing");
      await act(async () => {
        answers[1]("/up/notes-2.txt");
        await done;
      });
      expect(result.current.uploading).toBe(false);
      expect(result.current.pending[0]).toEqual(
        expect.objectContaining({ id, path: "/up/notes-2.txt", name: "notes.txt", editable: true }),
      );
      expect(result.current.pending[0].syncState).toBeUndefined();
      expect(result.current.pastedTextOf(id)).toBe("edited text");
      expect(uploadedTexts()).toEqual(["first text", "edited text"]);
    });

    it("uploads nothing when the text did not change", async () => {
      const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
      const { id } = await attachPasted(result);
      await act(() => result.current.replacePastedText(id, "first text"));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(result.current.pending[0].path).toBe("/up/notes-1.txt");
    });

    it("removes the attachment when the edit leaves it blank", async () => {
      const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
      const { id } = await attachPasted(result);
      await act(() => result.current.replacePastedText(id, "  \n "));
      expect(result.current.entries).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("keeps a failed edit, flags it, and retries it even with the same text", async () => {
      const onError = vi.fn();
      const { result } = renderHook(() => useImageUpload(profile, onError));
      const { id } = await attachPasted(result);
      let done!: Promise<void>;
      act(() => {
        done = result.current.replacePastedText(id, "edited text");
      });
      await flush();
      await act(async () => {
        failures[1]();
        await done;
      });
      expect(onError).toHaveBeenCalledOnce();
      expect(result.current.hasUnsyncedEdit).toBe(true);
      expect(result.current.uploading).toBe(false);
      expect(result.current.pending[0]).toEqual(expect.objectContaining({ path: "/up/notes-1.txt", syncState: "failed" }));
      // The edit is not lost: opening it again shows what the user typed.
      expect(result.current.pastedTextOf(id)).toBe("edited text");

      act(() => {
        done = result.current.replacePastedText(id, "edited text");
      });
      await flush();
      await act(async () => {
        answers[2]("/up/notes-3.txt");
        await done;
      });
      expect(result.current.hasUnsyncedEdit).toBe(false);
      expect(result.current.pending[0].path).toBe("/up/notes-3.txt");
    });

    it("drops the answer to an older edit once a newer one was committed", async () => {
      const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
      const { id } = await attachPasted(result);
      let older!: Promise<void>;
      let newer!: Promise<void>;
      act(() => {
        older = result.current.replacePastedText(id, "second");
      });
      await flush();
      act(() => {
        newer = result.current.replacePastedText(id, "third");
      });
      await flush();
      await act(async () => {
        answers[2]("/up/notes-third.txt");
        await newer;
        answers[1]("/up/notes-second.txt");
        await older;
      });
      expect(result.current.pending[0].path).toBe("/up/notes-third.txt");
      expect(result.current.pastedTextOf(id)).toBe("third");
      expect(result.current.uploading).toBe(false);
    });

    it("does not bring back an attachment removed while its edit uploads", async () => {
      const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
      const { id } = await attachPasted(result);
      let done!: Promise<void>;
      act(() => {
        done = result.current.replacePastedText(id, "edited");
      });
      await flush();
      act(() => result.current.remove("/up/notes-1.txt"));
      await act(async () => {
        answers[1]("/up/notes-2.txt");
        await done;
      });
      expect(result.current.entries).toEqual([]);
    });

    it("gives files picked from disk no text to edit", async () => {
      const { result } = renderHook(() => useImageUpload(profile, vi.fn()));
      let done!: Promise<File[]>;
      act(() => {
        done = result.current.addFiles([new File(["x"], "a.txt", { type: "text/plain" })]);
      });
      await flush();
      await act(async () => {
        answers[0]("/up/a.txt");
        await done;
      });
      expect(result.current.pending[0].editable).toBeUndefined();
      expect(result.current.pastedTextOf(result.current.pending[0].id!)).toBeUndefined();
    });
  });
});
