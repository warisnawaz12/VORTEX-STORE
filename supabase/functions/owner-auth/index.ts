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

    const body = await req.json();
    const submitted = typeof body?.token === "string" ? body.token : "";
    if (submitted.length < 32 || submitted.length > 256 || !constantTimeEqual(submitted, ownerToken)) {
      return reply(401, { error: "Access denied." });
    }

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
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
