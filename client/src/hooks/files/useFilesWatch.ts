import { useEffect, useRef, useState } from "react";
import { resolveConnection } from "@/lib/profiles/connectionResolver";
import { BrokerRevokedError } from "@/lib/profiles/tailnetBroker";
import { markProfileRevoked } from "@/lib/profiles/profileRevocation";
import type { Profile } from "@/lib/profiles/profiles";

export interface ChangeSignal {
  path: string;
  token: number;
}

/** Live refresh — sends a full currently visible set (the tree's expanded
 * dirs, or the one file an editor tab shows) to the relay's `/files` watch
 * endpoint, and turns `dir_changed`/`file_changed` notifications into
 * signals the tree and the editor tab react to by invalidating just that
 * one path. Each user opens its own connection: the tree in the side panel
 * and every visible file tab. A basic fixed-delay reconnect (not the exponential backoff
 * `TerminalView` uses) is enough here — losing this connection only means
 * falling back to manual refresh (reopening the folder/file), not a broken
 * feature. */
export function useFilesWatch(profile: Profile, sessionId: string, dirs: string[], files: string[]) {
  const [dirChanged, setDirChanged] = useState<ChangeSignal | null>(null);
  const [fileChanged, setFileChanged] = useState<ChangeSignal | null>(null);
  // Counts connections that opened: a change made while the socket was down
  // (or before it first opened) was never announced, so a user that must not
  // miss one re-reads when this moves.
  const [opened, setOpened] = useState(0);
  const tokenRef = useRef(0);
  const dirsFilesRef = useRef({ dirs, files });
  dirsFilesRef.current = { dirs, files };
  const sendRef = useRef<() => void>(() => {});

  useEffect(() => {
    let cancelled = false;
    let socket: WebSocket | undefined;
    let reconnectTimer: number | undefined;

    function sendWatchState(ws: WebSocket): void {
      if (ws.readyState !== WebSocket.OPEN) return;
      const { dirs: watchedDirs, files: watchedFiles } = dirsFilesRef.current;
      ws.send(JSON.stringify({ type: "watch", dirs: watchedDirs, files: watchedFiles }));
    }

    // A tailnet connection needs its own fresh, unspent connect token on
    // every new TCP connection — a reconnect
    // after `close` is a brand-new one, so this resolves again on every
    // call instead of reusing whatever `connect()` used the first time.
    function connect(): void {
      if (cancelled) return;
      resolveConnection(profile)
        .then(({ host, port, token }) => {
          if (cancelled) return;
          const params = new URLSearchParams({ session: sessionId });
          if (token) params.set("token", token);
          const ws = new WebSocket(`ws://${host}:${String(port)}/files?${params.toString()}`);
          socket = ws;
          sendRef.current = () => sendWatchState(ws);

          ws.addEventListener("open", () => {
            sendWatchState(ws);
            setOpened((count) => count + 1);
          });
          ws.addEventListener("message", (event) => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(event.data as string);
            } catch {
              return;
            }
            if (typeof parsed !== "object" || parsed === null) return;
            const type = (parsed as { type?: unknown }).type;
            const path = (parsed as { path?: unknown }).path;
            if (typeof path !== "string") return;
            tokenRef.current += 1;
            if (type === "dir_changed") setDirChanged({ path, token: tokenRef.current });
            else if (type === "file_changed") setFileChanged({ path, token: tokenRef.current });
          });
          ws.addEventListener("close", () => {
            if (socket !== ws || cancelled) return;
            reconnectTimer = window.setTimeout(connect, 2000);
          });
        })
        .catch((error: unknown) => {
          console.error("[anywh] failed to resolve a connection for the files watch:", error);
          if (cancelled) return;
          // Terminal — this device's connection was deliberately revoked and
          // will never succeed again, unlike every other reason this could
          // fail (network blip, relay down), which are worth retrying.
          if (error instanceof BrokerRevokedError) {
            markProfileRevoked(profile.id);
            return;
          }
          reconnectTimer = window.setTimeout(connect, 2000);
        });
    }
    connect();

    return () => {
      cancelled = true;
      window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [profile, sessionId]);

  useEffect(() => {
    sendRef.current();
  }, [dirs, files]);

  return { dirChanged, fileChanged, opened };
}

