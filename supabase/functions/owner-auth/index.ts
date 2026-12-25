import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aa = enc.encode(a);
  const bb = enc.encode(b);
  let diff = aa.length ^ bb.length;
  const size = Math.max(aa.length, bb.length);
  for (let i = 0; i < size; i++) diff |= (aa[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed." });

  try {
    const ownerToken = Deno.env.get("VORTEX_OWNER_TOKEN") ?? "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    if (!ownerToken || ownerToken.length < 32 || !serviceKey || !supabaseUrl) {
      return reply(503, { error: "Owner verification is not configured securely." });
    }

    const contentLength = Number(req.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > 2048) {
      return reply(413, { error: "Request too large." });
    }

    let body: Record<string, unknown> = {};
    try {
      const rawBody = await req.text();
      if (new TextEncoder().encode(rawBody).byteLength > 2048) {
        return reply(413, { error: "Request too large." });
      }
      const parsed = JSON.parse(rawBody);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
    } catch {
      return reply(400, { error: "Invalid request." });
    }
    const submitted = typeof body.token === "string" ? body.token : "";
    const ip = (
      req.headers.get("cf-connecting-ip") ??
      req.headers.get("x-real-ip") ??
      req.headers.get("x-forwarded-for")?.split(",").map((part) => part.trim()).filter(Boolean).at(-1) ??
      "unknown"
    ).slice(0, 128);

    const digest = async (value: string) => {
      const bytes = new TextEncoder().encode(value);
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    const ipHash = await digest(`${ownerToken}:ip:${ip}`);
    const tokenHash = await digest(`${ownerToken}:token:${submitted.slice(0, 256)}`);

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const limited = await admin.rpc("consume_vortex_owner_auth_attempt", {
      p_ip_hash: ipHash,
      p_token_hash: tokenHash,
    });
    if (limited.error) return reply(503, { error: "Owner verification is temporarily unavailable." });
    if (limited.data !== true) {
      return new Response(JSON.stringify({ error: "Too many attempts. Try again later." }), {
        status: 429,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "900" },
      });
    }

    if (submitted.length < 32 || submitted.length > 256 || !constantTimeEqual(submitted, ownerToken)) {
      return reply(401, { error: "Access denied." });
    }
    const ownerEmail = "owner@vortexstore.io";
    let ownerUser: any = null;

    const created = await admin.auth.admin.createUser({
      email: ownerEmail,
      password: crypto.randomUUID() + crypto.randomUUID(),
      email_confirm: true,
      app_metadata: { vortex_role: "owner" },
    });

    if (!created.error && created.data.user) {
      ownerUser = created.data.user;
    } else {
      const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
      if (listed.error) return reply(500, { error: "Owner account could not be loaded." });
      ownerUser = listed.data.users.find((user: any) => user.email?.toLowerCase() === ownerEmail);
      if (!ownerUser) return reply(500, { error: "Owner account could not be provisioned." });
      const updated = await admin.auth.admin.updateUserById(ownerUser.id, {
        app_metadata: { ...(ownerUser.app_metadata ?? {}), vortex_role: "owner" },
      });
      if (updated.error || !updated.data.user) return reply(500, { error: "Owner authorization could not be updated." });
      ownerUser = updated.data.user;
    }

    const profile = await admin.from("profiles").upsert({
      id: ownerUser.id,
      username: "Owner",
      email: ownerEmail,
      role: "owner",
      dealer_requested: false,
    }, { onConflict: "id" });
    if (profile.error) return reply(500, { error: "Owner profile could not be initialized." });

    const link = await admin.auth.admin.generateLink({ type: "magiclink", email: ownerEmail });
    const tokenHash = link.data?.properties?.hashed_token;
    if (link.error || !tokenHash) return reply(500, { error: "Secure Owner session could not be created." });

    return reply(200, { success: true, tokenHash, type: "magiclink" });
  } catch (_error) {
    return reply(500, { error: "Owner verification failed. Please try again." });
  }
});
