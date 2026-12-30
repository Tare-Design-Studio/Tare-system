import sharp from "sharp";
import {
  deleteFromDrive,
  ensureMediaFolder,
  extractFolderId,
  uploadToDriveFolder,
} from "@/lib/drive/client";

export interface StoredFile {
  /** Value for storage_path / webp_path: "<drive file id>/<uuid>.<ext>". */
  path: string;
  driveFileId: string;
}

interface StoreArgs {
  /** Subfolder of the app's own media folder. */
  folder: string;
  /** Folder linked by a user. Tried first; the app's own folder is the fallback. */
  linkedFolder?: string | null;
  /** Human-readable name shown in Drive, without extension. */
  label: string;
  ext: string;
  mimeType: string;
  bytes: Uint8Array;
}

export async function storeFile(args: StoreArgs): Promise<StoredFile> {
  const file = { name: `${args.label}.${args.ext}`, mimeType: args.mimeType, bytes: args.bytes };
  const linked = extractFolderId(args.linkedFolder);

  let driveFileId: string | null = null;
  if (linked) {
    // The app's Drive account may not have access to a folder somebody pasted.
    driveFileId = await uploadToDriveFolder({ folderId: linked, ...file }).catch(() => null);
  }
  driveFileId ??= await uploadToDriveFolder({ folderId: await ensureMediaFolder(args.folder), ...file });

  return { path: `${driveFileId}/${crypto.randomUUID()}.${args.ext}`, driveFileId };
}

// Compressed copy that screens display. Best-effort: on failure the caller
// stores NULL and the original is served, so a bad EXIF header or an exotic
// colour profile degrades quality instead of failing the upload.
export async function storeWebp(args: Omit<StoreArgs, "ext" | "mimeType">): Promise<StoredFile | null> {
  try {
    const bytes = await toWebp(args.bytes);
    return await storeFile({ ...args, folder: `${args.folder} (compressed)`, linkedFolder: null, bytes, ext: "webp", mimeType: "image/webp" });
  } catch {
    return null;
  }
}

export function toWebp(bytes: Uint8Array): Promise<Buffer> {
  return sharp(bytes)
    .rotate() // honour EXIF orientation before stripping it
    .resize({ width: 1600, withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer();
}

/** Undo uploads whose database row could not be written. */
export async function discardFiles(files: Array<StoredFile | null>): Promise<void> {
  await Promise.allSettled(files.filter((f) => f !== null).map((f) => deleteFromDrive(f.driveFileId)));
}

/** "Project — Site Engineer — 2026-05-17 14-30", in IST and safe as a file name. */
export function mediaLabel(...parts: string[]): string {
  const stamp = new Date()
    .toLocaleString("en-CA", {
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
      timeZone: "Asia/Kolkata",
    })
    .replace(", ", " ")
    .replace(":", "-");
  return [...parts.map((p) => p.replace(/[\\/:*?"<>|]/g, "").trim()).filter(Boolean), stamp].join(" — ");
}
