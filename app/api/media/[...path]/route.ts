import { NextRequest, NextResponse } from "next/server";
import { readFromDrive } from "@/lib/drive/client";
import { toWebp } from "@/lib/media/store";
import { verifyMedia } from "@/lib/media/url";

type Ctx = { params: Promise<{ path: string[] }> };

const TYPE: Record<string, string> = {
  webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  heic: "image/heic", heif: "image/heif", pdf: "application/pdf", dwg: "application/acad",
  webm: "audio/webm", m4a: "audio/mp4", mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav",
};

// Serves a Google Drive file behind a URL signed by mediaUrl(). Makes no
// Supabase call. Long public cache headers let Vercel's CDN answer repeat
// views, so Drive is read roughly once per file per week per region.
// Images that are not already webp are shrunk to a 1600px webp first.
export async function GET(req: NextRequest, { params }: Ctx) {
  const [bucket, ...rest] = (await params).path;
  const path = rest.join("/");
  const query = req.nextUrl.searchParams;
  const download = query.get("n") ?? "";

  if (!bucket || !path || !verifyMedia(bucket, path, Number(query.get("e")), query.get("s") ?? "", download)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let bytes: Buffer;
  try {
    bytes = await readFromDrive(rest[0]);
  } catch (err) {
    const status = (err as { status?: number }).status === 404 ? 404 : 502;
    return NextResponse.json({ error: "File unavailable" }, { status, headers: { "Cache-Control": "no-store" } });
  }

  let type = TYPE[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
  if (type.startsWith("image/") && type !== "image/webp") {
    try {
      bytes = await toWebp(bytes);
      type = "image/webp";
    } catch {
      // Not a convertible image — serve as stored.
    }
  }

  const headers: Record<string, string> = {
    "Content-Type": type,
    "Cache-Control": "public, max-age=604800, s-maxage=604800, immutable",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
  };
  if (download) headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(download)}`;

  // Safari refuses to play <audio> unless byte ranges are honoured.
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (range) {
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : Infinity, bytes.length - 1);
    if (start > end) {
      return new NextResponse(null, { status: 416, headers: { "Content-Range": `bytes */${bytes.length}` } });
    }
    headers["Content-Range"] = `bytes ${start}-${end}/${bytes.length}`;
    return new NextResponse(new Uint8Array(bytes.subarray(start, end + 1)), { status: 206, headers });
  }

  return new NextResponse(new Uint8Array(bytes), { headers });
}
