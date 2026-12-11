import { useCallback, useMemo, useState } from "react";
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
}

/** One file the composer took in, from the moment it was picked until it is
 * sent or removed. `id` is local and exists before the relay has answered,
 * so an in-flight file can be told apart from its neighbours. */
export type AttachmentEntry =
  | { id: string; status: "uploading"; name: string }
  | { id: string; status: "ready"; name: string; attachment: PendingAttachment };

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
  /** Empties the ready ones without revoking the object URLs — used when
   * sending, since the message in the log becomes the owner of those
   * previews. */
  clearWithoutRevoke: () => void;
}

let nextEntryId = 0;

export function useImageUpload(profile: Profile, onError: (message: string) => void): UseImageUploadResult {
  const dict = useDict();
  const [entries, setEntries] = useState<AttachmentEntry[]>([]);

  /** Uploads one file whose entry already exists as `uploading`; on success
   * the entry turns `ready`, on failure it is dropped and the error reported.
   * Resolves whether it ended up attached. */
  const uploadOne = useCallback(
    async (file: File, kind: AttachmentKind, id: string): Promise<boolean> => {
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
        setEntries((prev) =>
          prev.map((entry) => (entry.id === id ? { id, status: "ready", name: entry.name, attachment } : entry)),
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

  const clearWithoutRevoke = useCallback(() => setEntries((prev) => prev.filter((entry) => entry.status !== "ready")), []);

  const pending = useMemo(
    () => entries.flatMap((entry) => (entry.status === "ready" ? [entry.attachment] : [])),
    [entries],
  );
  const uploading = entries.some((entry) => entry.status === "uploading");

  return { entries, pending, uploading, addFiles, remove, clearWithoutRevoke };
}
