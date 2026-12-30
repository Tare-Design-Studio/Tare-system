import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { mediaUrl } from "@/lib/media/url";

// Signs a chat image for viewing.
//
// mediaUrl() signs whatever it is given, so authorization happens first,
// through the caller's own client: RLS on
// chat_attachments admits the row only to its uploader or to someone who can
// read a message carrying it.

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const supabase = await createClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data: asset } = await supabase
    .from("chat_attachments")
    .select("id, bucket, storage_path, webp_path, mime_type, file_name, scan_status")
    .eq("id", id)
    .maybeSingle();

  if (!asset) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const a = asset;

  // No scanner runs in this stack today, so every row sits at 'pending' (113).
  // This refuses the two states that mean "do not serve this" — 'infected' for
  // a future scanner, 'quarantined' for an operator pulling a specific file by
  // hand. It deliberately does NOT require 'clean': that would block every
  // image ever uploaded. The real control on a chat image is that its signed
  // URL is handed only to the conversation's participants. That URL stays valid
  // for up to two weeks and may be cached for one, so quarantining a file stops
  // new links but not one already opened.
  if (a.scan_status === "infected" || a.scan_status === "quarantined") {
    return NextResponse.json({ error: "Unavailable" }, { status: 403 });
  }

  // Images serve the webp derivative when one exists. A document has no
  // derivative, so this falls through to the original for PDF and DWG (117).
  const path = a.webp_path ?? a.storage_path;

  // A PDF opens in the browser; a DWG has no viewer and is only ever a
  // download, so it is served as an attachment under its original name rather
  // than as a UUID the recipient has to rename by hand.
  //
  // Keyed on the stored extension, not the MIME type: one of the DWG types
  // browsers send is `image/vnd.dwg`, so a startsWith("image/") test would
  // classify a drawing as a picture and drop the filename.
  const storedExt = a.storage_path.split(".").pop()?.toLowerCase() ?? "";
  const isDoc = storedExt === "pdf" || storedExt === "dwg";
  return NextResponse.json({ url: mediaUrl(a.bucket, path, isDoc ? a.file_name ?? "" : ""), file_name: a.file_name, mime_type: a.mime_type });
}
