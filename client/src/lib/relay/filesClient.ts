import type { EditorLocality } from "@/lib/platform/editorLinks";
import type { Profile } from "@/lib/profiles/profiles";
import { authHeaders, resolveConnection } from "@/lib/profiles/connectionResolver";

// Client for the work dir file panel's protocol — mirrors
// `fsBrowse.ts`'s pattern (thin fetch wrappers over the relay's HTTP API),
// but rooted at a session's cwd instead of an arbitrary path (see
// relay/src/fsFiles.ts).

export interface FileEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  size: number;
  mtimeMs: number;
}

export interface FilesListResult {
  root: string;
  path: string;
  entries: FileEntry[];
}

export type FileReadResult =
  | {
      kind: "text";
      path: string;
      content: string;
      size: number;
      mtimeMs: number;
      truncated: boolean;
      /** What a save must be based on. Absent when the file can't be saved
       * from the editor: truncated, not UTF-8 (`notEditable`), or a relay
       * from before saving existed. */
      sha256?: string;
      notEditable?: "encoding";
    }
  | { kind: "image"; path: string; size: number; mtimeMs: number; mime: string }
  | { kind: "binary"; path: string; size: number; mtimeMs: number };

/** Resolves the relay's actual base URL for `profile` — the sidecar's local
 * address for a tailnet profile, `host`/`relayPort` straight for a direct
 * one (`resolveConnection`) — plus the connect token, if any,
 * that has to ride along on every one of these requests. */
async function resolveBase(profile: Profile): Promise<{ base: string; token?: string }> {
  const { host, port, token } = await resolveConnection(profile);
  return { base: `http://${host}:${port}`, token };
}

async function getJson<T>(url: string, token?: string): Promise<T> {
  const response = await fetch(url, { headers: authHeaders(token) });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${String(response.status)}`);
  }
  return response.json() as Promise<T>;
}

async function postJson<T>(url: string, payload: unknown, token?: string): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${String(response.status)}`);
  }
  return response.json() as Promise<T>;
}

/** `path` omitted lists the session's root. Lazy by design — the caller
 * (`FileTree`) only ever asks for one folder at a time, never recursively. */
export async function listFiles(profile: Profile, sessionId: string, path?: string, showHidden?: boolean): Promise<FilesListResult> {
  const params = new URLSearchParams({ session: sessionId });
  if (path) params.set("path", path);
  if (showHidden) params.set("all", "1");
  const { base, token } = await resolveBase(profile);
  return getJson<FilesListResult>(`${base}/files/list?${params.toString()}`, token);
}

export async function readFile(profile: Profile, sessionId: string, path: string): Promise<FileReadResult> {
  const params = new URLSearchParams({ session: sessionId, path });
  const { base, token } = await resolveBase(profile);
  return getJson<FileReadResult>(`${base}/files/read?${params.toString()}`, token);
}

export type FileWriteResult =
  | { ok: true; sha256: string; size: number; mtimeMs: number }
  /** The file changed on disk since `baseSha256` was read; `sha256` is
   * what is there now — saving again with it overwrites on purpose. */
  | { ok: false; reason: "conflict"; sha256: string }
  /** Gone from disk since it was opened. */
  | { ok: false; reason: "not_found" }
  /** A relay from before saving existed: the route itself is missing. */
  | { ok: false; reason: "unsupported" }
  | { ok: false; reason: "failed"; error: string };

/** Overwrites an existing text file, only if the disk still matches
 * `baseSha256` (the hash `readFile` returned). The relay refuses a save
 * from a stale buffer instead of erasing what changed in between. */
export async function writeFile(profile: Profile, sessionId: string, path: string, content: string, baseSha256: string): Promise<FileWriteResult> {
  const { base, token } = await resolveBase(profile);
  const response = await fetch(`${base}/files/write`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify({ session: sessionId, path, content, baseSha256 }),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string; sha256?: string; size?: number; mtimeMs?: number };
  if (response.ok && typeof body.sha256 === "string") {
    return { ok: true, sha256: body.sha256, size: body.size ?? 0, mtimeMs: body.mtimeMs ?? 0 };
  }
  if (body.error === "conflict" && typeof body.sha256 === "string") return { ok: false, reason: "conflict", sha256: body.sha256 };
  if (body.error === "not_found") return { ok: false, reason: "not_found" };
  // An unknown route answers a bare 404 with no JSON body.
  if (response.status === 404 && body.error === undefined) return { ok: false, reason: "unsupported" };
  return { ok: false, reason: "failed", error: body.error ?? `HTTP ${String(response.status)}` };
}

export interface ChatPathResolution {
  target: string | null;
  isDirectory: boolean;
  existingDirs: string[];
}

/** Resolves a path mentioned in chat text (`MarkdownContent`'s `code`
 * override) — server-side, since a bare filename needs a search under the
 * session's root and a wrong last segment needs an ancestor walk, neither
 * of which the client can do cheaply (see relay/src/fsFiles.ts). */
export async function resolveChatPath(profile: Profile, sessionId: string, path: string): Promise<ChatPathResolution> {
  const params = new URLSearchParams({ session: sessionId, path });
  const { base, token } = await resolveBase(profile);
  return getJson<ChatPathResolution>(`${base}/files/resolve?${params.toString()}`, token);
}

function rawFilePath(sessionId: string, path: string, mtimeMs: number): string {
  // `?v=<mtimeMs>` busts the webview's cache so a changed image (agent
  // overwrote it, or the watch noticed a change) actually
  // reloads instead of showing stale bytes.
  const params = new URLSearchParams({ session: sessionId, path, v: String(mtimeMs) });
  return `/files/raw?${params.toString()}`;
}

/** Direct URL for a plain `<img src>` — only valid for a direct-mode
 * profile, whose `host`/`relayPort` are real, dialable values. A tailnet
 * profile's are the sidecar placeholder (`isTailnetProfile`), and every
 * connection through the tunnel needs its own fresh, single-use connect
 * token — something a plain image tag has no way to attach,
 * and that a *second* image load (e.g. after the watch reports a change)
 * would just get rejected as a replay if it somehow could. See
 * `fetchRawFile` below for that case. */
export function rawFileUrl(profile: Profile, sessionId: string, path: string, mtimeMs: number): string {
  return `http://${profile.host}:${profile.relayPort}${rawFilePath(sessionId, path, mtimeMs)}`;
}

/** Tailnet-mode counterpart of `rawFileUrl` — fetches the bytes with a
 * proper `Authorization` header and hands back a `Blob`, unchanged from the
 * relay (no re-encoding, so no quality loss); the caller turns it into an
 * object URL (`URL.createObjectURL`) for an `<img src>`. Works for a direct
 * profile too (the header is simply absent), so a caller doesn't need to
 * branch on profile mode itself if it doesn't already for other reasons —
 * `FileViewer` still does, to keep paying zero extra cost (no JS-mediated
 * fetch, native browser caching/progressive decode) for the common
 * self-host case, which is the majority of anywh's users. */
export async function fetchRawFile(profile: Profile, sessionId: string, path: string, mtimeMs: number): Promise<Blob> {
  const { base, token } = await resolveBase(profile);
  const response = await fetch(`${base}${rawFilePath(sessionId, path, mtimeMs)}`, { headers: authHeaders(token) });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  return response.blob();
}

function chatMediaPath(sessionId: string, path: string): string {
  return `/files/media?${new URLSearchParams({ session: sessionId, path }).toString()}`;
}

/** Where an `<img>`/`<video>` loads an image or video the chat shows inline
 * (`/files/media`: any path on the relay's machine, media types only, see
 * relay/src/fs/chatMedia.ts) — for a direct profile only, same reason as
 * `rawFileUrl`. No cache-busting `v`: unlike the file panel the chat has no
 * mtime for a path the agent wrote, and the relay revalidates by ETag
 * instead, so a screenshot taken again under the same name still reloads. */
export function chatMediaUrl(profile: Profile, sessionId: string, path: string): string {
  return `http://${profile.host}:${profile.relayPort}${chatMediaPath(sessionId, path)}`;
}

/** `chatMediaUrl`'s bytes fetched with the connection's own token — what a
 * tailnet profile needs, and what a download reads with progress. Rejects on
 * a non-2xx answer, so a missing file is an error, not an empty body. */
export async function fetchChatMedia(profile: Profile, sessionId: string, path: string, signal?: AbortSignal): Promise<Response> {
  const { base, token } = await resolveBase(profile);
  const response = await fetch(`${base}${chatMediaPath(sessionId, path)}`, { headers: authHeaders(token), signal });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  return response;
}

/** `dir` omitted creates at the session's root — today the only caller
 * (`FileTree`'s panel-level "new file" context menu) never creates inside a
 * specific folder. */
export async function createFile(profile: Profile, sessionId: string, name: string, dir?: string): Promise<{ path: string }> {
  const { base, token } = await resolveBase(profile);
  return postJson(`${base}/files/create`, { session: sessionId, dir: dir ?? null, name }, token);
}

/** `dir` omitted uploads at the session's root — mirrors `createFile`'s
 * confinement/fail-closed behavior (relay/src/fsFiles.ts), just with the
 * dropped file's bytes as content instead of an empty file. `content` is
 * sent as the raw request body (not multipart/JSON), same style as
 * `imageUpload.ts`'s `uploadAttachment`. */
export async function uploadFile(profile: Profile, sessionId: string, name: string, content: ArrayBuffer, dir?: string): Promise<{ path: string }> {
  const params = new URLSearchParams({ session: sessionId, name });
  if (dir) params.set("dir", dir);
  const { base, token } = await resolveBase(profile);
  const response = await fetch(`${base}/files/upload?${params.toString()}`, {
    method: "POST",
    headers: authHeaders(token),
    body: content,
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${String(response.status)}`);
  }
  return response.json() as Promise<{ path: string }>;
}

/** Recursive and permanent — the relay refuses the session root. */
export async function deleteFolder(profile: Profile, sessionId: string, path: string): Promise<void> {
  const { base, token } = await resolveBase(profile);
  await postJson(`${base}/files/delete-dir`, { session: sessionId, path }, token);
}

/** File-only write surface — the context menu that drives these (`FileTree`)
 * never shows delete/rename for a directory row. */
export async function deleteFile(profile: Profile, sessionId: string, path: string): Promise<void> {
  const { base, token } = await resolveBase(profile);
  await postJson(`${base}/files/delete`, { session: sessionId, path }, token);
}

/** Renames within the same directory — `newName` is a bare filename, never
 * a full path (see `relay/src/fsFiles.ts`). Returns the new absolute path
 * so the caller can move an open tab to follow the file. */
export async function renameFile(profile: Profile, sessionId: string, path: string, newName: string): Promise<{ path: string }> {
  const { base, token } = await resolveBase(profile);
  return postJson(`${base}/files/rename`, { session: sessionId, path, newName }, token);
}

/** One entry of `/host-info`'s `agents` — every agent id this relay's
 * `SELECTABLE_AGENT_IDS` (server.ts) names AND has its binary actually
 * installed (a relay without `codex` on `$PATH` only ever reports
 * `"claude"`, even though both are selectable in principle). Capability
 * values are relay's `CapabilityLevel` strings ("native"/"bridged"/"none"),
 * kept as `Record<string, string>` rather than mirroring the full
 * `AgentCapability` union client-side — no consumer here reads a specific
 * key yet. */
export interface SelectableAgentInfo {
  id: string;
  capabilities: Record<string, string>;
  /** CLI version for display (`0.46.0`); an older relay omits it. */
  version?: string;
}

export interface HostInfo {
  hostname: string;
  platform: string;
  editor: EditorLocality;
  /** Optional: an older relay simply omits it, same shape as `version`
   * (server.ts) — empty/absent until the boot-time detection probe
   * resolves. */
  agents?: SelectableAgentInfo[];
  /** The relay's own version; absent from a relay older than the field. */
  version?: string;
  /** Features this relay has that an older one lacks, by name (`bots`);
   * absent from a relay older than the list, which has none of them. */
  features?: string[];
  /** Whether the relay can install a release over itself (`supported`)
   * and, when not, why: `managed_elsewhere` (the Homebrew build),
   * `managed_by_app` (the relay the macOS app ships and updates),
   * `source_checkout`, `not_installer_layout`. Absent from a relay older
   * than the field. */
  updateSupport?: string;
}

/** Whether/how the client can open a file panel path in a local editor —
 * `editor: null` means both `ANYWH_EDITOR_LOCAL` and
 * `ANYWH_EDITOR_SSH` are unset relay-side, and the feature should be
 * hidden entirely (see `relay/src/editorHostInfo.ts`). */
export async function getHostInfo(profile: Profile): Promise<HostInfo> {
  const { base, token } = await resolveBase(profile);
  return getJson<HostInfo>(`${base}/host-info`, token);
}

/** Where the relay's self-update stands (`GET /relay/update`), from a relay
 * that names `self_update` among its features. */
export type RelayUpdateStatus =
  | { state: "unsupported"; reason: string }
  | { state: "idle" }
  | { state: "installing"; version: string }
  | { state: "installed"; version: string }
  /** `step` only from a relay recent enough to name it. */
  | { state: "failed"; version: string; code: string; step?: string; message: string };

export async function getRelayUpdateStatus(profile: Profile): Promise<RelayUpdateStatus> {
  const { base, token } = await resolveBase(profile);
  return getJson<RelayUpdateStatus>(`${base}/relay/update`, token);
}

/** Asks the relay to install `version` over itself. It restarts onto it on
 * its own once no turn is in flight. Rejects with the relay's error code
 * (`unsupported`, `not_newer`, `busy`, `bad_version`). */
export async function requestRelayUpdate(profile: Profile, version: string): Promise<RelayUpdateStatus> {
  const { base, token } = await resolveBase(profile);
  return postJson<RelayUpdateStatus>(`${base}/relay/update`, { version }, token);
}
