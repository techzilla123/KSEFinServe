import { Readable } from "node:stream";
import { google } from "googleapis";
import { createClient } from "@supabase/supabase-js";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const folderId = process.env.EVENT_GALLERY_DRIVE_FOLDER_ID || process.env.GOOGLE_DRIVE_GALLERY_FOLDER_ID;

function getDrive() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("Google Drive is not configured yet. Add the service account and gallery folder ID in Netlify.");
  const credentials = JSON.parse(raw.trim().replace(/^\uFEFF/, ""));
  if (credentials.private_key?.includes("\\n") && !credentials.private_key.includes("\n")) credentials.private_key = credentials.private_key.replace(/\\n/g, "\n");
  const auth = new google.auth.GoogleAuth({ credentials, scopes: ["https://www.googleapis.com/auth/drive"] });
  return { auth, drive: google.drive({ version: "v3", auth }) };
}

function tokenFrom(req: Request) {
  return (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
}

async function requireEventsAdmin(req: Request) {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_SERVICE_ROLE_KEY;
  const token = tokenFrom(req);
  if (!url || !key || !token) return false;
  const admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) return false;
  const meta = data.user.user_metadata || {};
  return meta.role === "Administrator" || (Array.isArray(meta.permissions) && meta.permissions.includes("insights"));
}

function toPhoto(file: any) {
  return {
    id: file.id,
    name: file.name || "Past event",
    caption: file.description || "",
    mediaUrl: file.mimeType?.startsWith("video/")
      ? `https://drive.google.com/file/d/${encodeURIComponent(file.id)}/preview`
      : `https://drive.google.com/uc?export=view&id=${encodeURIComponent(file.id)}`,
    mimeType: file.mimeType || "image/jpeg",
    createdAt: file.createdTime || "",
  };
}

export default async function handler(req: Request) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!folderId) return json({ error: "Set EVENT_GALLERY_DRIVE_FOLDER_ID in Netlify to connect the gallery folder." }, 503);
  try {
    const { auth, drive } = getDrive();
    if (req.method === "GET") {
      const result = await drive.files.list({
        q: `'${folderId}' in parents and trashed = false and (mimeType contains 'image/' or mimeType contains 'video/')`,
        orderBy: "createdTime desc",
        pageSize: 100,
        fields: "files(id,name,description,mimeType,createdTime)",
      });
      return json({ photos: (result.data.files || []).map(toPhoto) });
    }
    if (!(await requireEventsAdmin(req))) return json({ error: "Sign in with an events administrator account to manage gallery photos." }, 401);
    if (req.method === "POST") {
      const body = await req.json();
      if (body.action === "start") {
        const mimeType = String(body.mimeType || "");
        const isImage = mimeType.startsWith("image/");
        const isVideo = mimeType.startsWith("video/");
        const size = Number(body.size || 0);
        const sizeLimit = isVideo ? 40 * 1024 * 1024 : 4 * 1024 * 1024;
        if ((!isImage && !isVideo) || size < 1 || size > sizeLimit) return json({ error: `Choose a supported image (up to 4 MB) or video (up to 40 MB).` }, 400);
        const authClient = await auth.getClient();
        const tokenResult = await authClient.getAccessToken();
        const accessToken = typeof tokenResult === "string" ? tokenResult : tokenResult.token;
        if (!accessToken) throw new Error("Google Drive authentication did not return an access token.");
        const response = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,description,mimeType,createdTime", {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", "X-Upload-Content-Type": mimeType, "X-Upload-Content-Length": String(size) },
          body: JSON.stringify({ name: String(body.name || "Past event media").slice(0, 180), description: String(body.caption || "").slice(0, 1000), parents: [folderId] }),
        });
        if (!response.ok) throw new Error(`Google Drive could not start the upload (${response.status}).`);
        const uploadUrl = response.headers.get("location");
        if (!uploadUrl) throw new Error("Google Drive did not return an upload session.");
        return json({ uploadUrl });
      }
      if (body.action === "chunk") {
        const uploadUrl = String(body.uploadUrl || "");
        const safeUrl = new URL(uploadUrl);
        if (safeUrl.hostname !== "www.googleapis.com" || !safeUrl.pathname.startsWith("/upload/drive/v3/files")) return json({ error: "Invalid Google Drive upload session." }, 400);
        const bytes = Buffer.from(String(body.contentBase64 || ""), "base64");
        const offset = Number(body.offset || 0);
        const total = Number(body.total || 0);
        if (!bytes.length || bytes.length > 3 * 1024 * 1024 || offset < 0 || total < 1 || offset + bytes.length > total) return json({ error: "Invalid upload chunk." }, 400);
        const upload = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Length": String(bytes.length), "Content-Range": `bytes ${offset}-${offset + bytes.length - 1}/${total}` }, body: bytes });
        if (upload.status === 308) return json({ complete: false });
        if (!upload.ok) throw new Error(`Google Drive rejected an upload chunk (${upload.status}).`);
        const file = await upload.json();
        await drive.permissions.create({ fileId: file.id, requestBody: { type: "anyone", role: "reader" } });
        return json({ photo: toPhoto(file) }, 201);
      }
      const mimeType = String(body.mimeType || "");
      const isImage = mimeType.startsWith("image/");
      const isVideo = mimeType.startsWith("video/");
      if (!body.contentBase64 || (!isImage && !isVideo)) return json({ error: "Choose an image or video to upload." }, 400);
      const bytes = Buffer.from(String(body.contentBase64), "base64");
      const sizeLimit = isVideo ? 40 * 1024 * 1024 : 4 * 1024 * 1024;
      if (!bytes.length || bytes.length > sizeLimit) return json({ error: `Choose a ${isVideo ? "video" : "image"} smaller than ${isVideo ? "40" : "4"} MB.` }, 400);
      const created = await drive.files.create({
        requestBody: { name: String(body.name || "Past event photo").slice(0, 180), description: String(body.caption || "").slice(0, 1000), parents: [folderId] },
        media: { mimeType, body: Readable.from(bytes) },
        fields: "id,name,description,mimeType,createdTime",
      });
      await drive.permissions.create({ fileId: created.data.id!, requestBody: { type: "anyone", role: "reader" } });
      return json({ photo: toPhoto(created.data) }, 201);
    }
    if (req.method === "DELETE") {
      const body = await req.json();
      const id = String(body.id || "");
      if (!id) return json({ error: "Photo ID is required." }, 400);
      const existing = await drive.files.get({ fileId: id, fields: "id,parents" });
      if (!existing.data.parents?.includes(folderId)) return json({ error: "That image is not in the past-events gallery." }, 404);
      await drive.files.delete({ fileId: id });
      return json({ ok: true });
    }
    return json({ error: "Method not allowed." }, 405);
  } catch (error) {
    console.error("Past event gallery error:", error);
    return json({ error: error instanceof Error ? error.message : "The Google Drive gallery request failed." }, 500);
  }
}
