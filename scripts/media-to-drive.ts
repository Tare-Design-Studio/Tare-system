#!/usr/bin/env node
// Move files from Supabase Storage to Google Drive and repoint their rows.
//
//   npx tsx scripts/media-to-drive.ts [--source .env.some-project] [--limit N]
//
// Rows are read and updated through DATABASE_URL in .env. Files come from
// backups/media/<storage path> when present; otherwise, with --source, they are
// downloaded once from that env file's Supabase project and kept there.
// Safe to re-run: moved rows have bucket = 'drive' and are not picked up again.
// Nothing is deleted from Supabase Storage.
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { parse } from "dotenv";
import { Pool } from "pg";
import { ensureMediaFolder } from "../lib/drive/client";
import { projectFolder } from "../lib/media/projectFolder";
import { projectFileName, storeFile, storeWebp, discardFiles, type StoredFile } from "../lib/media/store";

const CACHE = path.join(__dirname, "..", "backups", "media");
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const sourceEnv = arg("--source") ? parse(fs.readFileSync(arg("--source")!)) : null;
const limit = Number(arg("--limit") ?? 100000);
const MIME: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
  heic: "image/heic", heif: "image/heif", pdf: "application/pdf", dwg: "application/acad",
};

async function load(bucket: string, file: string): Promise<Buffer> {
  const local = path.join(CACHE, file);
  if (fs.existsSync(local)) return fs.readFileSync(local);
  if (!sourceEnv) throw new Error("not in backups/media and no --source given");
  const key = sourceEnv.SUPABASE_SERVICE_ROLE_KEY;
  const res = await fetch(`${sourceEnv.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/${bucket}/${file}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, bytes);
  return bytes;
}

interface Row {
  tbl: "media_assets" | "chat_attachments";
  id: string; bucket: string; storage_path: string; webp_path: string | null;
  project_id: string | null; kind: string | null; project: string; person: string; day: string;
}

// audit_log keeps only the newest 100 rows per tenant (075), so auditing every
// move would push out the real history. The audit trigger is off only inside this
// transaction: a crash rolls it back on, and other writers wait instead of
// going unaudited.
async function repoint(db: Pool, r: Row, original: StoredFile, webp: StoredFile | null) {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query("begin");
    if (r.tbl === "media_assets") {
      await client.query("alter table media_assets disable trigger trg_audit_media_assets");
      await client.query(
        `update media_assets set bucket = 'drive', storage_path = $2, webp_path = $3, drive_file_id = $4,
                drive_sync_status = 'synced', drive_sync_error = null, drive_synced_at = now() where id = $1`,
        [r.id, original.path, webp?.path ?? null, original.driveFileId]);
      await client.query("alter table media_assets enable trigger trg_audit_media_assets");
    } else {
      await client.query(
        "update chat_attachments set bucket = 'drive', storage_path = $2, webp_path = $3 where id = $1",
        [r.id, original.path, webp?.path ?? null]);
    }
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}

async function main() {
  const db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 4 });
  const { rows } = await db.query<Row>(
    `select 'media_assets' tbl, m.id, m.bucket, m.storage_path, m.webp_path, m.project_id, m.kind, p.name project,
            u.full_name person, to_char(m.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24-MI') as day
       from media_assets m join projects p on p.id = m.project_id join users u on u.id = m.uploaded_by where m.bucket <> 'drive'
     union all
     select 'chat_attachments', id, bucket, storage_path, webp_path, null, null, 'Chat', '',
            to_char(created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24-MI')
       from chat_attachments where bucket <> 'drive'
     limit $1`, [limit]);
  console.log(`${rows.length} rows to move`);

  let moved = 0;
  const failed: string[] = [];
  const queue = [...rows];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      const files: Array<StoredFile | null> = [];
      try {
        const bytes = await load(r.bucket, r.storage_path);
        const ext = r.storage_path.split(".").pop()!.toLowerCase();
        const mimeType = MIME[ext] ?? "application/octet-stream";
        const label = r.project_id ? projectFileName(r.person, r.project) : `Chat — ${r.day}`;
        const folderId = r.project_id
          ? await projectFolder(r.project_id, r.kind === "site_image" ? "site_image" : "drawing")
          : await ensureMediaFolder("Chat");
        const original = await storeFile({ folderId, label, ext, mimeType, bytes });
        files.push(original);
        const webp = mimeType.startsWith("image/") ? await storeWebp(r.project, label, bytes) : null;
        files.push(webp);
        await repoint(db, r, original, webp);
        if (++moved % 25 === 0) console.log(`${moved}/${rows.length}`);
      } catch (err) {
        // A lost connection can hide a commit that went through. Delete the new
        // files only when the row is known not to use them.
        const now = await db.query(`select bucket from ${r.tbl} where id = $1`, [r.id]).catch(() => null);
        if (now && now.rows[0]?.bucket !== "drive") await discardFiles(files);
        else if (files.length) console.log(`check by hand: ${r.tbl} ${r.id}, Drive files ${files.map((f) => f?.driveFileId).join(", ")}`);
        failed.push(`${r.tbl} ${r.id} ${r.storage_path}: ${(err as Error).message}`);
      }
    }
  }));
  await db.end();
  console.log(`moved ${moved}, failed ${failed.length}`);
  failed.slice(0, 20).forEach((f) => console.log("  " + f));
  if (failed.length > 20) console.log(`  … ${failed.length - 20} more`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
