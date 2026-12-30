import sharp from "sharp";
import { deleteFromDrive, ensureMediaFolder, uploadToDriveFolder } from "@/lib/drive/client";

export interface StoredFile {
  /** Value for storage_path / webp_path: "<drive file id>/<uuid>.<ext>". */
  path: string;
  driveFileId: string;
}

interface StoreArgs {
  folderId: string;
  /** File name shown in Drive, without extension. */
  label: string;
  ext: string;
  mimeType: string;
  bytes: Uint8Array;
}

export async function storeFile({ folderId, label, ext, mimeType, bytes }: StoreArgs): Promise<StoredFile> {
  const driveFileId = await uploadToDriveFolder({ folderId, name: `${label}.${ext}`, mimeType, bytes });
  return { path: `${driveFileId}/${crypto.randomUUID()}.${ext}`, driveFileId };
}

// Compressed copy that screens display. Best-effort: on failure the caller
// stores NULL and the original is served, so a bad EXIF header or an exotic
// colour profile degrades quality instead of failing the upload.
// `group` names the subfolder of the app's own media folder.
export async function storeWebp(group: string, label: string, bytes: Uint8Array): Promise<StoredFile | null> {
  try {
    return await storeFile({
      folderId: await ensureMediaFolder(`${group} (compressed)`),
      label, ext: "webp", mimeType: "image/webp", bytes: await toWebp(bytes),
    });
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

const clean = (part: string) => part.replace(/[\\/:*?"<>|]/g, "").trim();

/** "Person - Project", the name of a project photo or drawing in Drive. */
export function projectFileName(person: string, project: string): string {
  return `${clean(person) || "Unknown"} - ${clean(project) || "Project"}`;
}

/** "Broadcast — 2026-05-17 14-30", in IST and safe as a file name. */
export function mediaLabel(...parts: string[]): string {
  const stamp = new Date()
    .toLocaleString("en-CA", {
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
      timeZone: "Asia/Kolkata",
    })
    .replace(", ", " ")
    .replace(":", "-");
  return [...parts.map(clean).filter(Boolean), stamp].join(" — ");
}
