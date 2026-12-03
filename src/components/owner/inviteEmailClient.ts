"use client";

import { supabase } from "@/lib/supabase";
import { IS_LIVE } from "@/lib/mode";

const ROUTE = "/api/invites/send";

async function accessToken(): Promise<string | null> {
  try {
    const { data } = await supabase().auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

/** Whether this site emails crew invites. The public demo never does, and never asks. */
export async function inviteEmailConfigured(): Promise<boolean> {
  if (!IS_LIVE) return false;
  const token = await accessToken();
  if (!token) return false;
  try {
    const res = await fetch(ROUTE, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    if (!res.ok) return false;
    const body: unknown = await res.json();
    return !!body && typeof body === "object" && (body as { configured?: unknown }).configured === true;
  } catch {
    return false;
  }
}

export type InviteEmailOutcome =
  | { sent: true }
  /** `message`: a sentence for the owner when the server gave one (rate limit, invite gone). */
  | { sent: false; message: string | null };

/** Asks the server to email one invite. Never throws; the link on screen is always the fallback. */
export async function emailInvite(inviteId: string): Promise<InviteEmailOutcome> {
  if (!IS_LIVE) return { sent: false, message: null };
  const token = await accessToken();
  if (!token) return { sent: false, message: null };
  try {
    const res = await fetch(ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ invite_id: inviteId }),
      cache: "no-store",
    });
    let body: { sent?: unknown; error?: unknown } = {};
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === "object") body = parsed;
    } catch {
      // The status carries the answer.
    }
    if (res.ok && body.sent === true) return { sent: true };
    return { sent: false, message: !res.ok && typeof body.error === "string" && body.error ? body.error : null };
  } catch {
    return { sent: false, message: null };
  }
}
