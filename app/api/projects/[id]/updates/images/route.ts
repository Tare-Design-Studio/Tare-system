import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { discardFiles, mediaLabel, storeFile, storeWebp, type StoredFile } from "@/lib/media/store";
import { DRIVE_BUCKET } from "@/lib/media/url";

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
const EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
  "image/heic": "heic", "image/heif": "heif",
};

type Ctx = { params: Promise<{ id: string }> };

// Uploads a site image to Google Drive and creates a media_assets row.
// Used by Team Members and Site Engineers when posting an update with photos.
export async function POST(req: NextRequest, { params }: Ctx) {
  const { id: project_id } = await params;
  const supabase = await createClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data: canUpload } = await supabase.rpc("has_capability", {
    p_capability: "images:upload",
    p_project_id: project_id,
  });
  if (!canUpload) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "No file" }, { status: 400 });
  if (file.size > MAX_BYTES) return NextResponse.json({ error: "Image exceeds 10 MB" }, { status: 400 });
  if (!ALLOWED.has(file.type)) return NextResponse.json({ error: "Unsupported image type" }, { status: 400 });

  const service = createServiceClient();

  // Confirm the uploader is assigned to the project (mirrors media_assets RLS).
  const { data: assignment } = await service
    .from("project_assignments")
    .select("id")
    .eq("project_id", project_id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!assignment) return NextResponse.json({ error: "Forbidden — project is not assigned to you" }, { status: 403 });

  // Site engineers post site images; team members post drawings.
  const { data: profile } = await service
    .from("users")
    .select("role")
    .eq("id", user.id)
    .single();
  const kind = profile?.role === "site_engineer" ? "site_image" : "drawing";

  const ext = EXT[file.type] ?? "jpg";
  const bytes = new Uint8Array(await file.arrayBuffer());

  const { data: project } = await service
    .from("projects")
    .select("name, drive_folder_url")
    .eq("id", project_id)
    .single();
  const folder = project?.name ?? "Project";
  const label = mediaLabel(folder, kind === "site_image" ? "Site Engineer" : "Team Member");

  // The original is the archive copy; the webp is what phones download.
  let original: StoredFile;
  let webp: StoredFile | null;
  try {
    original = await storeFile({
      folder, linkedFolder: project?.drive_folder_url, label, ext, mimeType: file.type, bytes,
    });
    webp = await storeWebp({ folder, label, bytes });
  } catch (err) {
    console.error("Drive upload failed", err);
    return NextResponse.json({ error: "Could not save the image to Google Drive" }, { status: 502 });
  }

  const { data, error } = await service
    .from("media_assets")
    .insert({
      project_id,
      storage_path: original.path,
      webp_path: webp?.path ?? null,
      bucket: DRIVE_BUCKET,
      drive_file_id: original.driveFileId,
      drive_sync_status: "synced",
      drive_synced_at: new Date().toISOString(),
      kind,
      uploaded_by: user.id,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    .select("id, storage_path, bucket")
    .single();

  if (error) {
    await discardFiles([original, webp]);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json(
    { data: { ...data, drive_sync_status: "synced" } },
    { status: 201 },
  );
}
