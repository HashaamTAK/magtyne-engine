// magtyne engine · team-invite edge function
// creates invited users with the service role (never shipped to the browser).
// - { bootstrap: true }            → only while auth.users is empty · creates the seeded owner
// - { email, name, role, perms }   → caller must be owner/admin/manage_users · creates a teammate
// returns a one-time temporary password · the engine forces a password change on first sign in.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function tempPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const s = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  return `magtyne-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "post only" });
  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch { return json(400, { error: "invalid json" }); }

  // bootstrap: the first user ever becomes the seeded owner
  if (body.bootstrap) {
    const { data, error } = await admin.auth.admin.listUsers({ perPage: 1 });
    if (error) return json(500, { error: error.message });
    if (data.users.length > 0) return json(403, { error: "already bootstrapped" });
    const { data: inv } = await admin.from("workspace_invites")
      .select("email,name").eq("role", "owner").is("accepted_at", null).limit(1).maybeSingle();
    if (!inv) return json(400, { error: "no owner invite seeded" });
    const pw = tempPassword();
    const { error: cErr } = await admin.auth.admin.createUser({
      email: inv.email, password: pw, email_confirm: true, user_metadata: { name: inv.name },
    });
    if (cErr) return json(400, { error: cErr.message });
    return json(200, { ok: true, email: inv.email, tempPassword: pw });
  }

  // normal invite: caller must manage the workspace
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return json(401, { error: "sign in first" });
  const caller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const { data: { user } } = await caller.auth.getUser();
  if (!user) return json(401, { error: "sign in first" });
  const { data: me } = await admin.from("workspace_members")
    .select("workspace_id,role,permissions").eq("user_id", user.id).limit(1).maybeSingle();
  const perms: string[] = (me?.permissions as string[]) || [];
  const canManage = me && (me.role === "owner" || me.role === "admin" || perms.includes("manage_users") || perms.includes("*"));
  if (!me || !canManage) return json(403, { error: "you cannot manage users" });

  const email = String(body.email || "").trim().toLowerCase();
  const name = String(body.name || "").trim();
  const role = body.role === "admin" ? "admin" : "member";
  const permissions = Array.isArray(body.permissions) ? body.permissions.filter((p: unknown) => typeof p === "string") : [];
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(400, { error: "enter a valid email" });

  const { data: existing } = await admin.from("workspace_members")
    .select("user_id").eq("workspace_id", me.workspace_id).ilike("email", email).maybeSingle();
  if (existing) return json(400, { error: "already a member" });

  await admin.from("workspace_invites").delete()
    .eq("workspace_id", me.workspace_id).ilike("email", email).is("accepted_at", null);
  const { error: iErr } = await admin.from("workspace_invites")
    .insert({ workspace_id: me.workspace_id, email, name, role, permissions, invited_by: user.id });
  if (iErr) return json(500, { error: iErr.message });

  const pw = tempPassword();
  const { error: cErr } = await admin.auth.admin.createUser({
    email, password: pw, email_confirm: true, user_metadata: { name },
  });
  if (cErr) return json(400, { error: cErr.message });
  return json(200, { ok: true, email, tempPassword: pw });
});
