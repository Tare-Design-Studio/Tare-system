import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { ensureMediaFolder } from "@/lib/drive/client";
import { discardFiles, mediaLabel, storeFile, storeWebp, type StoredFile } from "@/lib/media/store";
import { DRIVE_BUCKET } from "@/lib/media/url";

// Chat file upload. Same Google Drive storage and webp derivative as the
// project image route, but always in the app's own "Chat" folder: a phone snap
// in a DM does not belong in a folder shared with a customer.
//
// These rows live in chat_attachments rather than media_assets, whose
// project_id is NOT NULL and so cannot hold a DM image.

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB

// Images get the sharp/webp derivative below. Documents are stored as-is —
// there is nothing to downscale, and a DWG must come back byte-identical or it
// is not the drawing that was sent.
const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
  "image/heic": "heic", "image/heif": "heif",
};

// DWG has no registered IANA type, so browsers disagree: Chrome on macOS sends
// "" for an unknown extension, Windows may send application/acad from the
// registry, and some CAD installs register image/vnd.dwg. Trusting file.type
// alone would reject real drawings depending on the sender's machine, so the
// extension is the fallback — see resolveKind().
const DOC_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "application/acad": "dwg",
  "image/vnd.dwg": "dwg",
  "application/dwg": "dwg",
  "drawing/dwg": "dwg",
};
const DOC_EXTENSIONS = new Set(["pdf", "dwg"]);

/**
 * Decide what this upload is, from the MIME type where the browser gave a
 * usable one and from the filename where it did not.
 *
 * Returns null when the file is neither an allowed image nor an allowed
 * document, which the caller turns into a 400.
 */
function resolveKind(file: File): { kind: "image" | "file"; ext: string } | null {
  const mime = file.type.toLowerCase();
  if (IMAGE_TYPES[mime]) return { kind: "image", ext: IMAGE_TYPES[mime] };
  if (DOC_TYPES[mime]) return { kind: "file", ext: DOC_TYPES[mime] };

  // MIME was empty or unrecognised. A PNG/JPG that lands here is a
  // misconfigured client rather than the norm, so only the document
  // extensions are honoured — an image with a lying MIME type would break
  // sharp below, and rejecting it is the safer failure.
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (DOC_EXTENSIONS.has(ext)) return { kind: "file", ext };

  return null;
}

export async function POST(req: NextRequest) {
  const supabase = await createClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const form = await req.formData().catch(() => null);
  const conversation_id = form?.get("conversation_id");
  const file = form?.get("file");

  if (typeof conversation_id !== "string") {
    return NextResponse.json({ error: "conversation_id required" }, { status: 400 });
  }
  if (!(file instanceof File)) return NextResponse.json({ error: "No file" }, { status: 400 });
  if (file.size > MAX_BYTES) return NextResponse.json({ error: "File exceeds 10 MB" }, { status: 400 });

  const resolved = resolveKind(file);
  if (!resolved) {
    return NextResponse.json(
      { error: "Unsupported file type. Allowed: JPG, PNG, PDF, DWG." },
      { status: 400 },
    );
  }

  // Authorization: read the conversation through the caller's own client. RLS
  // returns nothing for a thread they cannot see, so an upload cannot be
  // parked against someone else's DM. This must happen before any storage
  // write — otherwise a stranger could fill the Drive.
  const { data: conv } = await supabase
    .from("chat_conversations")
    .select("id, tenant_id")
    .eq("id", conversation_id)
    .maybeSingle();
  if (!conv) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });

  const service = createServiceClient();
  const tenant_id = (conv as { tenant_id: string }).tenant_id;

  const { kind, ext } = resolved;
  const bytes = new Uint8Array(await file.arrayBuffer());

  // file.type can be "" for a DWG (see resolveKind). Storing that would make
  // the object serve as application/octet-stream on download, so fall back to a
  // type derived from the extension we settled on.
  const contentType = file.type || (ext === "pdf" ? "application/pdf" : "application/acad");

  // Images only get a webp. A PDF or DWG has no derivative — sharp would throw
  // on both, and a "thumbnail" of a drawing is not what the recipient wants.
  let original: StoredFile;
  let webp: StoredFile | null = null;
  try {
    const label = mediaLabel(file.name.replace(/\.[^.]*$/, "") || "Chat file");
    original = await storeFile({ folderId: await ensureMediaFolder("Chat"), label, ext, mimeType: contentType, bytes });
    if (kind === "image") webp = await storeWebp("Chat", label, bytes);
  } catch (err) {
    console.error("Drive upload failed", err);
    return NextResponse.json({ error: "Could not save the file to Google Drive" }, { status: 502 });
  }

  const { data, error } = await service
    .from("chat_attachments")
    .insert({
      tenant_id,
      uploaded_by: user.id,
      bucket: DRIVE_BUCKET,
      storage_path: original.path,
      webp_path: webp?.path ?? null,
      // Never file.type: it is "" for a DWG on some browsers, and the download
      // route hands this straight to the viewer as the Content-Type.
      mime_type: contentType,
      // Shown in the message bubble. A UUID storage path tells the recipient
      // nothing about which drawing they were sent. Trimmed because the column
      // is unbounded text and the name comes from the client.
      file_name: file.name.slice(0, 255),
      byte_size: file.size,
    })
    .select("id, storage_path, webp_path, mime_type, file_name, scan_status")
    .single();

  if (error) {
    // Orphaned files would otherwise accumulate in a folder nobody lists.
    await discardFiles([original, webp]);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // `kind` tells the caller which message_type to post ('image' or 'file', 117).
  // Derived here rather than re-sniffed client-side so both halves agree.
  return NextResponse.json({ data, kind }, { status: 201 });
}
