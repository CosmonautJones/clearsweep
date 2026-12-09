import { createClient } from "@supabase/supabase-js";
import { RateLimiter } from "@/lib/geocode/rateLimit";
import { isUuid } from "@/lib/authLogic";
import { IS_LIVE } from "@/lib/mode";
import { bearerToken, fullUserIdFor } from "./auth";
import { mailConfig, sendMail, type MailMessage, type MailResult } from "./email";
import { serverEnv } from "./env";
import { json, readJsonObject } from "./http";
import { inviteLink, inviteOrigin, renderInviteEmail } from "./inviteEmail";

type Env = Record<string, string | undefined>;

/** What `invite_for_email` returns (docs/superpowers/specs/polish-db-interface.md, A4). */
export interface InviteForEmail {
  invite_id: string;
  email: string;
  full_name: string | null;
  token: string;
  expires_at: string | null;
}
export type DbError = { code?: string; message?: string };
export interface InviteDb {
  /** Service-role only. Refuses anyone who is not the owner, an unusable invite, and too many emails. */
  inviteForEmail(ownerId: string, inviteId: string): Promise<{ data: InviteForEmail | null; error: DbError | null }>;
  markEmailed(inviteId: string): Promise<{ error: DbError | null }>;
  releaseEmailed?(inviteId: string): Promise<{ error: DbError | null }>;
}

export interface InviteSendDeps {
  live: boolean;
  env: Env;
  verify: (token: string) => Promise<string | null | "unconfigured">;
  db: (url: string, serviceKey: string) => InviteDb;
  send: (message: MailMessage, env: Env) => Promise<MailResult>;
  limiter: RateLimiter;
  log: (line: string) => void;
}

function supabaseDb(url: string, serviceKey: string): InviteDb {
  const sb = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  return {
    async inviteForEmail(ownerId, inviteId) {
      const { data, error } = await sb.rpc("invite_for_email", { p_owner: ownerId, p_invite_id: inviteId });
      const d = (data ?? null) as Partial<InviteForEmail> | null;
      if (error) return { data: null, error };
      if (!d || typeof d.email !== "string" || typeof d.token !== "string") return { data: null, error: { message: "Invite not found", code: "P0001" } };
      return {
        data: {
          invite_id: typeof d.invite_id === "string" ? d.invite_id : inviteId,
          email: d.email,
          full_name: typeof d.full_name === "string" && d.full_name.trim() ? d.full_name : null,
          token: d.token,
          expires_at: typeof d.expires_at === "string" ? d.expires_at : null,
        },
        error: null,
      };
    },
    async markEmailed(inviteId) {
      const { error } = await sb.rpc("invite_mark_emailed", { p_invite_id: inviteId });
      return { error };
    },
    async releaseEmailed(inviteId) {
      const { error } = await sb.rpc("invite_release_email", { p_invite_id: inviteId });
      return { error };
    },
  };
}

// A person inviting a crew sends a handful; the database also caps each owner at 20 an hour across all servers.
export const INVITE_LIMIT_PER_MINUTE = 6;

export function defaultDeps(): InviteSendDeps {
  return {
    live: IS_LIVE,
    env: process.env,
    // Owner-only: a session that still owes the two-step code is treated as signed out.
    verify: fullUserIdFor,
    db: supabaseDb,
    send: (message, env) => sendMail(message, env),
    limiter: sharedLimiter,
    log: (line) => console.error(line),
  };
}
const sharedLimiter = new RateLimiter(INVITE_LIMIT_PER_MINUTE, 60_000);

/**
 * Where invite links point: APP_URL, else the deployment's own production domain as the host reports
 * it (Vercel). Outside live mode the request's origin is accepted too, for local development. A live
 * server never takes the link's host from the request.
 */
export function appOrigin(env: Env, live: boolean, request: Request): string | null {
  const vercel = serverEnv("VERCEL_PROJECT_PRODUCTION_URL", env);
  return (
    inviteOrigin(serverEnv("APP_URL", env)) ??
    inviteOrigin(vercel ? `https://${vercel}` : null) ??
    (live ? null : inviteOrigin(new URL(request.url).origin))
  );
}

const missingFunction = (e: DbError) => e.code === "PGRST202" || e.code === "42883" || /could not find the function/i.test(e.message ?? "");
/** Our own SQL messages are written for people; anything else stays on the server. */
const ownMessage = (e: DbError) => ((e.code === "P0001" || /^CS\d{3}$/.test(e.code ?? "")) && e.message ? e.message : null);

async function signedIn(request: Request, deps: InviteSendDeps): Promise<{ userId: string } | { response: Response }> {
  const token = bearerToken(request);
  if (!token) return { response: json({ error: "Sign in to continue." }, 401) };
  let userId: string | null | "unconfigured";
  try {
    userId = await deps.verify(token);
  } catch {
    return { response: json({ error: "We couldn't check your session. Try again." }, 503) };
  }
  if (userId === "unconfigured") return { response: json({ error: "Invite emails are not set up." }, 503) };
  if (!userId) return { response: json({ error: "Sign in to continue." }, 401) };
  return { userId };
}

/** Everything the server needs before it can email an invite. */
function ready(deps: InviteSendDeps, request: Request) {
  const url = serverEnv("NEXT_PUBLIC_SUPABASE_URL", deps.env);
  const serviceKey = serverEnv("SUPABASE_SERVICE_ROLE_KEY", deps.env);
  const origin = appOrigin(deps.env, deps.live, request);
  const configured = deps.live && !!url && !!serviceKey && !!origin && !!mailConfig(deps.env);
  return { url, serviceKey, origin, configured };
}

/**
 * GET /api/invites/send → `{configured}`: whether this server emails invites (so the Crew screen
 * can say truthfully what "Create invite" does). Signed-in users only.
 */
export async function inviteEmailStatus(request: Request, deps: InviteSendDeps = defaultDeps()): Promise<Response> {
  const who = await signedIn(request, deps);
  if ("response" in who) return who.response;
  const wait = deps.limiter.check(who.userId);
  if (wait > 0) return json({ error: "Too many requests. Try again in a minute." }, 429, { "Retry-After": String(wait) });
  return json({ configured: ready(deps, request).configured });
}

/**
 * POST /api/invites/send `{invite_id}` → `{sent: true}` or `{sent: false, reason}`.
 *
 * The caller's token is checked with Supabase Auth; the database then confirms that user is the
 * owner and hands back the invite (service role only), so the recipient and the link are never
 * taken from the request. The link is `<APP_URL>/invite/<token>` and nothing else. Nothing about
 * the message is logged: not the address, the link, the token or the body.
 */
export async function sendInviteEmail(request: Request, deps: InviteSendDeps = defaultDeps()): Promise<Response> {
  const who = await signedIn(request, deps);
  if ("response" in who) return who.response;

  const wait = deps.limiter.check(who.userId);
  if (wait > 0) return json({ error: "Too many invite emails. Try again in a minute." }, 429, { "Retry-After": String(wait) });

  const parsed = await readJsonObject(request);
  if (!parsed.ok) return json({ error: parsed.status === 413 ? "That request is too large." : "Send a JSON object." }, parsed.status);
  const inviteId = parsed.value.invite_id;
  if (typeof inviteId !== "string" || !isUuid(inviteId)) return json({ error: "Check the request and try again." }, 400);

  // The public demo never sends mail: anyone can sit in its owner seat.
  if (!deps.live) return json({ sent: false, reason: "demo" });
  const { url, serviceKey, origin, configured } = ready(deps, request);
  if (!url || !serviceKey) return json({ sent: false, reason: "not_configured" });

  const db = deps.db(url, serviceKey);
  let invite: InviteForEmail;
  try {
    const { data, error } = await db.inviteForEmail(who.userId, inviteId.toLowerCase());
    if (error || !data) {
      const e = error ?? {};
      if (missingFunction(e)) return json({ sent: false, reason: "not_set_up" });
      const message = ownMessage(e);
      if (message === "Owners only") return json({ error: "Only the owner can send invites." }, 403);
      if (e.code === "CS011") return json({ error: message ?? "Too many invite emails. Try again later." }, 429);
      if (message) return json({ error: message }, 404);
      deps.log("invites: lookup failed");
      return json({ error: "We couldn't send that invite. Try again." }, 502);
    }
    invite = data;
  } catch {
    deps.log("invites: lookup failed");
    return json({ error: "We couldn't send that invite. Try again." }, 502);
  }

  if (!configured) return json({ sent: false, reason: "not_configured" });
  const link = inviteLink(origin, invite.token);
  if (!link) {
    deps.log("invites: link refused");
    return json({ sent: false, reason: "not_configured" });
  }

  const email = renderInviteEmail({ link, email: invite.email, fullName: invite.full_name, expiresAt: invite.expires_at });
  const result = await deps.send({ to: invite.email, ...email }, deps.env);
  if (!result.sent) {
    deps.log(`invites: send failed (${result.reason})`);
    try {
      await db.releaseEmailed?.(invite.invite_id);
    } catch {
      /* best-effort rollback */
    }
    return json({ sent: false, reason: result.reason === "not_configured" ? "not_configured" : "send_failed" });
  }
  try {
    const { error } = await db.markEmailed(invite.invite_id);
    if (error) deps.log("invites: sent, but could not be recorded");
  } catch {
    deps.log("invites: sent, but could not be recorded");
  }
  return json({ sent: true });
}
