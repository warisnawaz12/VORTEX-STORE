import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
    const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    if (!token || token === auth) return reply(401, { error: "Sign in as the store owner first." });
    const userClient = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await userClient.auth.getUser(token);
    if (error || !data.user || data.user.app_metadata?.vortex_role !== "owner") {
      return reply(403, { error: "Owner authorization required." });
    }
    const body = await req.json();
    if (!Array.isArray(body?.items) || body.items.length > 100) return reply(400, { error: "Invalid catalog payload." });
    const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error: saveError } = await admin.from("store_catalog").upsert({
      id: 1, items: body.items, updated_at: new Date().toISOString()
    });
    if (saveError) throw saveError;
    return reply(200, { success: true });
  } catch (error) {
    console.error("catalog update failed", error);
    return reply(500, { error: "Catalog update failed." });
  }
});
