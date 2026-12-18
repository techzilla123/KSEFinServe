import type { Config, Context } from "@netlify/functions";
import { createClient } from "@supabase/supabase-js";

const ZOOM_CLIENT_ID = process.env.ZOOM_CLIENT_ID!;
const ZOOM_CLIENT_SECRET = process.env.ZOOM_CLIENT_SECRET!;
const ZOOM_REDIRECT_URI = process.env.ZOOM_REDIRECT_URI!;
const SUPABASE_URL = process.env.VITE_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

const ADMIN_EMAIL = "admin@ksefinserve.com";

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error(
    "Missing Supabase env vars: VITE_SUPABASE_URL =",
    SUPABASE_URL ? "set" : "MISSING",
    "| SUPABASE_SERVICE_ROLE_KEY =",
    SUPABASE_SERVICE_ROLE_KEY ? "set" : "MISSING",
  );
}

const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  : null;

/**
 * Persist Zoom tokens for the admin user.
 *
 * Uses select-then-update/insert rather than `upsert(onConflict)` because the
 * latter needs a UNIQUE constraint on the conflict column, which the setup SQL
 * did not originally create. This works either way and never fails on a
 * duplicate row.
 */
async function storeTokens(tokens: {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}): Promise<{ error: { message: string; code?: string } | null }> {
  if (!supabase) return { error: { message: "Supabase client not configured" } };

  const expiresAt = Date.now() + tokens.expires_in * 1000;
  const payload = {
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: expiresAt,
    updated_at: new Date().toISOString(),
  };

  const { data: existing } = await supabase
    .from("zoom_tokens")
    .select("id")
    .eq("user_id", ADMIN_EMAIL)
    .maybeSingle();

  if (existing) {
    const { error } = await supabase
      .from("zoom_tokens")
      .update(payload)
      .eq("user_id", ADMIN_EMAIL);
    return { error };
  }

  const { error } = await supabase.from("zoom_tokens").insert({
    user_id: ADMIN_EMAIL,
    ...payload,
  });
  return { error };
}

export default async (req: Request, context: Context) => {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  if (error) {
    return new Response(`Zoom OAuth error: ${error}`, { status: 400 });
  }

  if (!code) {
    return new Response("Missing authorization code", { status: 400 });
  }

  if (!supabase) {
    return new Response(
      "Server misconfigured: missing SUPABASE_SERVICE_ROLE_KEY (redeploy after setting the env var)",
      { status: 500 }
    );
  }

  try {
    const tokenRes = await fetch(
      `https://zoom.us/oauth/token?grant_type=authorization_code&code=${code}&redirect_uri=${encodeURIComponent(ZOOM_REDIRECT_URI)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa(`${ZOOM_CLIENT_ID}:${ZOOM_CLIENT_SECRET}`)}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );

    const tokens = await tokenRes.json();

    if (!tokenRes.ok) {
      console.error("Token exchange failed:", tokens);
      return new Response("Failed to exchange code for tokens", { status: 500 });
    }

    // Store tokens in Supabase
    const { error: storeError } = await storeTokens(tokens);

    if (storeError) {
      console.error(
        "Failed to store Zoom tokens:",
        storeError.code ?? "",
        storeError.message,
        storeError
      );
      return new Response("Failed to store tokens", { status: 500 });
    }

    // Redirect to success page (no tokens in URL)
    const frontendUrl = process.env.URL || "http://localhost:8443";
    const redirectUrl = `${frontendUrl}/zoom-success?connected=true`;

    return Response.redirect(redirectUrl, 302);
  } catch (err) {
    console.error("Zoom callback error:", err);
    return new Response("Internal server error", { status: 500 });
  }
};

export const config: Config = {
  path: "/.netlify/functions/zoom-callback",
};