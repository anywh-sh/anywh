import { useCallback, useMemo, useRef, useState } from "react";
import { uploadAttachment } from "@/lib/relay/imageUpload";
import { captureVideoFrame } from "@/lib/videoPreview";
import { useDict } from "@/i18n";
import type { Profile } from "@/lib/profiles/profiles";
import { attachmentKindFor, type AttachmentKind } from "@/lib/composer/attachmentTypes";

export interface PendingAttachment {
  /** `file`: anything else the agent reads as is (text, code, PDF) — no
   * preview, shown as a named chip. */
  kind: AttachmentKind;
  /** Image: path of the image itself. Video: path of the original video —
   * stays referenced in the message alongside the frames, in case Claude
   * needs to run ffmpeg/ffprobe on it via Bash for something more specific.
   * File: the file itself. */
  path: string;
  /** The name the file had on the user's side — the relay saves it under a
   * fresh id, so this is what the chip and the message show. */
  name?: string;
  /** Absent only when the preview fails (e.g. video with a codec the
   * browser's `<video>` can't decode) — UI falls back to a generic icon. */
  previewUrl?: string;
  /** Video only: paths of the frames extracted on the relay, in
   * chronological order — this (not the video itself) is what becomes
   * `[imagem anexada]` in the message, since Claude only "sees" images via
   * `Read`, not video. */
  frames?: string[];
  /** Local id of the composer entry this came from — stable across a
   * re-upload, unlike `path`. Absent on attachments rebuilt from a sent
   * message (`parseWireMessage`). */
  id?: string;
  /** Born from a large paste: the composer can open it to view and edit the
   * text (`pastedTextOf` / `replacePastedText`). */
  editable?: boolean;
  /** An edit on its way to the relay (`syncing`), or one that failed to get
   * there (`failed`) — the relay's file still holds the previous text. */
  syncState?: "syncing" | "failed";
}

/** One file the composer took in, from the moment it was picked until it is
 * sent or removed. `id` is local and exists before the relay has answered,
 * so an in-flight file can be told apart from its neighbours. */
export type AttachmentEntry =
  | { id: string; status: "uploading"; name: string }
  | {
      id: string;
      status: "ready";
      name: string;
      attachment: PendingAttachment;
      /** Only for a large paste: the text it was attached with, or the edit
       * that replaced it (already on the relay unless `attachment.syncState`
       * says otherwise). Kept here rather than on `attachment`, which rides
       * into the message log. */
      pastedText?: string;
      /** Bumped on every edit, so the answer to an older re-upload is dropped. */
      editVersion?: number;
    };

export interface UseImageUploadResult {
  /** Every file taken in, in the order it was picked, uploading or not. */
  entries: AttachmentEntry[];
  /** The ready ones — what a send carries. */
  pending: PendingAttachment[];
  /** True while any file is still on its way to the relay. */
  uploading: boolean;
  /** Resolves with the files that did not end up attached — refused by type
   * or failed to upload (both already reported through `onError`). */
  addFiles: (files: FileList | File[]) => Promise<File[]>;
  remove: (path: string) => void;
  /** Attaches a large paste as a `.txt` file, keeping its text for editing.
   * Resolves whether it ended up attached (a failure is already reported). */
  addPastedText: (name: string, text: string) => Promise<boolean>;
  /** The text of an editable attachment, by entry id. */
  pastedTextOf: (id: string) => string | undefined;
  /** Commits an edit of a pasted attachment: nothing when the text is
   * unchanged, removes it when blank, otherwise re-uploads it and points
   * the attachment at the new file. */
  replacePastedText: (id: string, text: string) => Promise<void>;
  /** Some edit failed to reach the relay — a send now would carry the old text. */
  hasUnsyncedEdit: boolean;
  /** Empties the ready ones without revoking the object URLs — used when
   * sending, since the message in the log becomes the owner of those
   * previews. */
  clearWithoutRevoke: () => void;
}

let nextEntryId = 0;
let nextEditVersion = 0;

export function useImageUpload(profile: Profile, onError: (message: string) => void): UseImageUploadResult {
  const dict = useDict();
  const [entries, setEntries] = useState<AttachmentEntry[]>([]);
  // What `pastedTextOf` and `replacePastedText` read, so they see the entry
  // as of the last render rather than as of their own creation.
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  /** Uploads one file whose entry already exists as `uploading`; on success
   * the entry turns `ready`, on failure it is dropped and the error reported.
   * Resolves whether it ended up attached. */
  const uploadOne = useCallback(
    async (file: File, kind: AttachmentKind, id: string, pastedText?: string): Promise<boolean> => {
      let previewUrl: string | undefined;
      try {
        if (kind === "video") {
          // Best-effort: if the browser can't decode the codec, the
          // preview fails but the upload/frame extraction on the relay
          // (which uses ffmpeg, with much broader support) proceeds normally.
          try {
            previewUrl = await captureVideoFrame(file);
          } catch {
            previewUrl = undefined;
          }
        } else if (kind === "image") {
          previewUrl = URL.createObjectURL(file);
        }

        const result = await uploadAttachment(profile, file);
        const name = file.name || undefined;
        const attachment: PendingAttachment =
          kind === "video"
            ? { kind, path: result.path, name, previewUrl, frames: result.frames ?? [], id }
            : { kind, path: result.path, name, previewUrl, id };
        const editable = pastedText !== undefined ? { pastedText, editVersion: 0 } : {};
        if (pastedText !== undefined) attachment.editable = true;
        setEntries((prev) =>
          prev.map((entry) => (entry.id === id ? { id, status: "ready", name: entry.name, attachment, ...editable } : entry)),
        );
        return true;
      } catch (error) {
        if (previewUrl?.startsWith("blob:")) URL.revokeObjectURL(previewUrl);
        setEntries((prev) => prev.filter((entry) => entry.id !== id));
        const template = {
          image: dict.chat.composer.uploadFailedImage,
          video: dict.chat.composer.uploadFailedVideo,
          file: dict.chat.composer.uploadFailedFile,
        }[kind];
        onError(template.replace("{reason}", error instanceof Error ? error.message : String(error)));
        return false;
      }
    },
    [profile, onError, dict],
  );

  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      const attachable: { file: File; kind: AttachmentKind }[] = [];
      const refused: string[] = [];
      const notAttached: File[] = [];
      for (const file of Array.from(files)) {
        const kind = attachmentKindFor(file);
        if (kind) attachable.push({ file, kind });
        else {
          refused.push(file.name || dict.chat.composer.unnamedAttachment);
          notAttached.push(file);
        }
      }
      if (refused.length > 0) onError(dict.chat.composer.unsupportedAttachment.replace("{names}", refused.join(", ")));
      if (attachable.length === 0) return notAttached;

      // Every file gets its entry up front, so `uploading` stays true until
      // the last one of every batch lands — two overlapping calls (a paste
      // while a drop is still uploading) can no longer re-enable send early.
      const batch = attachable.map(({ file, kind }) => ({ file, kind, id: `attachment-${String(++nextEntryId)}` }));
      setEntries((prev) => [...prev, ...batch.map(({ file, id }) => ({ id, status: "uploading" as const, name: file.name }))]);

      for (const { file, kind, id } of batch) {
        if (!(await uploadOne(file, kind, id))) notAttached.push(file);
      }
      return notAttached;
    },
    [onError, dict, uploadOne],
  );

  const remove = useCallback((path: string) => {
    setEntries((prev) => {
      const target = prev.find((entry) => entry.status === "ready" && entry.attachment.path === path);
      if (target?.status === "ready" && target.attachment.previewUrl) URL.revokeObjectURL(target.attachment.previewUrl);
      return prev.filter((entry) => entry !== target);
    });
  }, []);

  const addPastedText = useCallback(
    async (name: string, text: string) => {
      const id = `attachment-${String(++nextEntryId)}`;
      setEntries((prev) => [...prev, { id, status: "uploading", name }]);
      return uploadOne(new File([text], name, { type: "text/plain" }), "file", id, text);
    },
    [uploadOne],
  );

  const pastedTextOf = useCallback((id: string) => {
    const entry = entriesRef.current.find((candidate) => candidate.id === id);
    return entry?.status === "ready" ? entry.pastedText : undefined;
  }, []);

  const replacePastedText = useCallback(
    async (id: string, text: string) => {
      const entry = entriesRef.current.find((candidate) => candidate.id === id);
      if (entry?.status !== "ready" || entry.pastedText === undefined) return;
      // A failed edit is retried even when the text is the same: the relay
      // still holds the one before it.
      if (text === entry.pastedText && entry.attachment.syncState !== "failed") return;
      if (text.trim() === "") {
        setEntries((prev) => prev.filter((candidate) => candidate.id !== id));
        return;
      }
      // Unique across calls, not derived from the entry: two commits before a
      // re-render would otherwise compute the same version.
      const editVersion = ++nextEditVersion;
      const settle = (patch: (current: Extract<AttachmentEntry, { status: "ready" }>) => AttachmentEntry) =>
        setEntries((prev) =>
          prev.map((candidate) => (candidate.id === id && candidate.status === "ready" && candidate.editVersion === editVersion ? patch(candidate) : candidate)),
        );
      setEntries((prev) =>
        prev.map((candidate) =>
          candidate.id === id && candidate.status === "ready"
            ? { ...candidate, pastedText: text, editVersion, attachment: { ...candidate.attachment, syncState: "syncing" } }
            : candidate,
        ),
      );
      try {
        const result = await uploadAttachment(profile, new File([text], entry.name, { type: "text/plain" }));
        settle((current) => ({ ...current, attachment: { ...current.attachment, path: result.path, syncState: undefined } }));
      } catch (error) {
        settle((current) => ({ ...current, attachment: { ...current.attachment, syncState: "failed" } }));
        onError(dict.chat.composer.uploadFailedFile.replace("{reason}", error instanceof Error ? error.message : String(error)));
      }
    },
    [profile, onError, dict],
  );

  const clearWithoutRevoke = useCallback(() => setEntries((prev) => prev.filter((entry) => entry.status !== "ready")), []);

  const pending = useMemo(
    () => entries.flatMap((entry) => (entry.status === "ready" ? [entry.attachment] : [])),
    [entries],
  );
  const uploading = entries.some(
    (entry) => entry.status === "uploading" || entry.attachment.syncState === "syncing",
  );
  const hasUnsyncedEdit = entries.some((entry) => entry.status === "ready" && entry.attachment.syncState === "failed");

  return {
    entries,
    pending,
    uploading,
    addFiles,
    remove,
    addPastedText,
    pastedTextOf,
    replacePastedText,
    hasUnsyncedEdit,
    clearWithoutRevoke,
  };
}
