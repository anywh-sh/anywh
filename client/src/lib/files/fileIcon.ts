import {
  Database,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileCog,
  FileDiff,
  FileImage,
  FileJson,
  FileKey,
  FileLock,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  FileVideo,
  type LucideIcon,
} from "lucide-react";

// The tree's file icons: one per kind of file, drawn in the same stroke and
// colour as the rest of the interface — a shape that says what the file is,
// never a brand colour. Unknown kinds fall back to the plain file.

export type FileKind =
  | "code"
  | "json"
  | "config"
  | "text"
  | "image"
  | "video"
  | "audio"
  | "archive"
  | "spreadsheet"
  | "shell"
  | "lock"
  | "key"
  | "font"
  | "database"
  | "diff"
  | "file";

const KIND_BY_EXTENSION: Record<string, FileKind> = {};
function register(kind: FileKind, extensions: string): void {
  for (const ext of extensions.split(" ")) KIND_BY_EXTENSION[ext] = kind;
}
register(
  "code",
  "ts tsx mts cts js jsx mjs cjs py rs go java kt kts swift c h cc cpp cxx hpp cs rb php lua zig dart scala vue svelte astro ex exs erl hs ml mli clj cljs r jl nim elm sol css scss sass less html htm xml gql graphql proto",
);
register("json", "json jsonc json5 ndjson");
register("config", "yaml yml toml ini conf cfg env properties plist");
register("text", "md mdx markdown txt rst adoc org pdf rtf log");
register("image", "png jpg jpeg gif webp avif bmp ico icns heic tiff svg");
register("video", "mp4 mov webm mkv avi m4v");
register("audio", "mp3 wav ogg flac m4a aac opus");
register("archive", "zip tar gz tgz bz2 xz zst 7z rar jar war deb rpm dmg");
register("spreadsheet", "csv tsv xls xlsx ods");
register("shell", "sh bash zsh fish ps1 psm1 bat cmd");
register("lock", "lock");
register("key", "pem key crt cer p12 pfx pub asc gpg");
register("font", "ttf otf woff woff2");
register("database", "sql sqlite sqlite3 db");
register("diff", "diff patch");

/** Whole names that say more than their extension (or have none). */
const KIND_BY_NAME: Record<string, FileKind> = {
  "package-lock.json": "lock",
  "pnpm-lock.yaml": "lock",
  "yarn.lock": "lock",
  "cargo.lock": "lock",
  "go.sum": "lock",
  dockerfile: "config",
  makefile: "config",
  ".gitignore": "config",
  ".gitattributes": "config",
  ".editorconfig": "config",
  ".npmrc": "config",
  ".nvmrc": "config",
  ".dockerignore": "config",
  ".prettierrc": "config",
  license: "text",
  readme: "text",
};

export function fileKind(name: string): FileKind {
  const lower = name.toLowerCase();
  const byName = KIND_BY_NAME[lower];
  if (byName) return byName;
  // `.env.local`, `.env.production`: the environment files, whatever follows.
  if (lower === ".env" || lower.startsWith(".env.")) return "config";
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return "file";
  return KIND_BY_EXTENSION[lower.slice(dot + 1)] ?? "file";
}

const ICON_BY_KIND: Record<FileKind, LucideIcon> = {
  code: FileCode,
  json: FileJson,
  config: FileCog,
  text: FileText,
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  archive: FileArchive,
  spreadsheet: FileSpreadsheet,
  shell: FileTerminal,
  lock: FileLock,
  key: FileKey,
  font: FileType,
  database: Database,
  diff: FileDiff,
  file: File,
};

export function fileIcon(name: string): LucideIcon {
  return ICON_BY_KIND[fileKind(name)];
}
