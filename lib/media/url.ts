import { createHmac, timingSafeEqual } from "crypto";

// Every uploaded file lives in Google Drive and is served through /api/media.
// Supabase only stores the reference, so viewing a file costs no Supabase
// egress. These URLs stay identical for a calendar week, which lets Vercel's
// CDN and the browser cache them; Drive is only read on a cache miss.
//
// A Drive file is stored on its row as bucket = DRIVE_BUCKET and
// path = "<drive file id>/<uuid>.<ext>".

export const DRIVE_BUCKET = "drive";
const WEEK = 7 * 24 * 60 * 60;

function sign(bucket: string, path: string, exp: number, download: string): string {
  return createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY!)
    .update(JSON.stringify([bucket, path, exp, download]))
    .digest("base64url");
}

// Only call after the caller has checked the viewer may see this object.
// `download` makes the browser save the file under that name.
export function mediaUrl(bucket: string, path: string, download = ""): string {
  const now = Math.floor(Date.now() / 1000);
  const exp = (Math.floor(now / WEEK) + 2) * WEEK; // valid 1–2 weeks
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const name = download ? `&n=${encodeURIComponent(download)}` : "";
  return `/api/media/${bucket}/${encoded}?e=${exp}&s=${sign(bucket, path, exp, download)}${name}`;
}

export function verifyMedia(bucket: string, path: string, exp: number, sig: string, download = ""): boolean {
  if (bucket !== DRIVE_BUCKET || !Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const expected = Buffer.from(sign(bucket, path, exp, download));
  const got = Buffer.from(sig);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

/** A PDF has no picture to show, so screens draw a tile for it instead. */
export function isPdf(path: string): boolean {
  return path.toLowerCase().endsWith(".pdf");
}
