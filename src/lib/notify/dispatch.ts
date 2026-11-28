import type { SupabaseClient } from "@supabase/supabase-js";
import { sendNotification } from "web-push";
import type { Role } from "@/lib/types";
import { isDeliverableAddress, selectChannels, type NotificationRow } from "./channels";
import { emailLink, renderEmail } from "./email";
import { notificationPath } from "./paths";
import { PROVIDER_TIMEOUT_MS, sendEmail } from "./resend";
import { decideDelivery, summarize, type ChannelResult, type DispatchSummary, type Outcome } from "./summary";

export const BATCH_SIZE = 50;
export const CONCURRENCY = 4;
const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const PUSH_TTL_SECONDS = 24 * 60 * 60;

export interface DispatchConfig {
  /** Site origin used for email links, no trailing slash needed. */
  appUrl: string;
  vapid: { publicKey: string; privateKey: string; subject: string } | null;
  email: { apiKey: string; from: string } | null;
}

/** Thrown when the batch itself can't be loaded; `step` is safe to log. */
export class DispatchError extends Error {
  constructor(public step: string) {
    super(`notify dispatch failed at ${step}`);
    this.name = "DispatchError";
  }
}

interface ProfileRow {
  id: string;
  role: Role;
  notify_push: boolean | null;
  notify_email: boolean | null;
}
interface SubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Logs carry a step name and a status code at most — never keys, addresses, endpoints or bodies. */
function log(message: string) {
  console.error(`notify: ${message}`);
}

function statusOf(e: unknown): number | null {
  const status = (e as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && status >= 100 && status <= 599 ? status : null;
}

/** Runs `worker` over `items`, at most `limit` at a time, in order. Worker errors are the worker's job. */
async function pool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/**
 * Delivers up to 50 undelivered notifications from the last 24 hours, oldest first.
 *
 * Each row is claimed first (`delivered_at` set where it is still null) so two overlapping runs —
 * the insert trigger and the cron flush often fire together — never send the same push or email
 * twice. A row whose every attempted channel failed is released again (`delivered_at` back to
 * null, `delivery_error` set) until it is two hours old.
 */
export async function runDispatch(db: SupabaseClient, config: DispatchConfig, now: Date = new Date()): Promise<DispatchSummary> {
  const { data: rowData, error: rowError } = await db
    .from("notifications")
    .select("id,user_id,job_id,kind,title,body,channels,created_at")
    .is("delivered_at", null)
    .gte("created_at", new Date(now.getTime() - LOOKBACK_MS).toISOString())
    .order("created_at", { ascending: true })
    .limit(BATCH_SIZE);
  if (rowError) throw new DispatchError("load notifications");
  const rows = (rowData ?? []) as NotificationRow[];
  if (!rows.length) return summarize([]);

  const userIds = [...new Set(rows.map((r) => r.user_id))];
  const { data: profileData, error: profileError } = await db
    .from("profiles")
    .select("id,role,notify_push,notify_email")
    .in("id", userIds);
  if (profileError) throw new DispatchError("load profiles");
  const profiles = new Map((profileData as ProfileRow[] | null ?? []).map((p) => [p.id, p]));

  const channelConfig = { push: !!config.vapid, email: !!config.email };
  const subscriptions = new Map<string, SubscriptionRow[]>();
  if (config.vapid) {
    const { data: subData, error: subError } = await db
      .from("push_subscriptions")
      .select("id,user_id,endpoint,p256dh,auth")
      .in("user_id", userIds);
    if (subError) throw new DispatchError("load subscriptions");
    for (const s of (subData as SubscriptionRow[] | null) ?? []) {
      subscriptions.set(s.user_id, [...(subscriptions.get(s.user_id) ?? []), s]);
    }
  }

  // One admin lookup per recipient per run. `undefined` = the lookup itself failed.
  const addresses = new Map<string, Promise<string | null | undefined>>();
  const addressFor = (userId: string) => {
    let hit = addresses.get(userId);
    if (!hit) {
      hit = db.auth.admin
        .getUserById(userId)
        .then(({ data, error }) => (error ? undefined : (data?.user?.email ?? null)))
        .catch(() => undefined);
      addresses.set(userId, hit);
    }
    return hit;
  };

  const pushTo = async (row: NotificationRow, role: Role, reasons: string[]): Promise<ChannelResult> => {
    const vapid = config.vapid;
    const subs = subscriptions.get(row.user_id) ?? [];
    if (!vapid || !subs.length) return "skipped";
    const payload = JSON.stringify({
      title: row.title,
      body: row.body,
      url: notificationPath(role, row.job_id),
      tag: row.id,
    });
    let sent = 0;
    let failed = 0;
    for (const sub of subs) {
      try {
        await sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, {
          vapidDetails: vapid,
          TTL: PUSH_TTL_SECONDS,
          timeout: PROVIDER_TIMEOUT_MS,
        });
        sent++;
      } catch (e) {
        const status = statusOf(e);
        if (status === 404 || status === 410) {
          // The browser dropped this subscription: forget it so it isn't tried again.
          subscriptions.set(row.user_id, (subscriptions.get(row.user_id) ?? []).filter((s) => s.id !== sub.id));
          const { error } = await db.from("push_subscriptions").delete().eq("id", sub.id);
          if (error) log("could not remove an expired push subscription");
        } else {
          failed++;
          reasons.push(`push: ${status ?? "error"}`);
          log(`push failed (${status ?? "no status"})`);
        }
      }
    }
    if (sent) return "sent";
    if (failed) return "failed";
    reasons.push("push: subscription expired");
    return "expired";
  };

  const emailTo = async (row: NotificationRow, role: Role, reasons: string[]): Promise<ChannelResult> => {
    const mail = config.email;
    if (!mail) return "skipped";
    const address = await addressFor(row.user_id);
    if (address === undefined) {
      reasons.push("email: lookup failed");
      log("recipient lookup failed");
      return "failed";
    }
    if (!isDeliverableAddress(address)) return "skipped";
    const result = await sendEmail({
      apiKey: mail.apiKey,
      from: mail.from,
      to: address,
      email: renderEmail({
        title: row.title,
        body: row.body,
        url: emailLink(config.appUrl, notificationPath(role, row.job_id)),
        buttonLabel: row.job_id ? "View in ClearSweep" : "Open ClearSweep",
      }),
      idempotencyKey: `clearsweep-notification-${row.id}`,
    });
    if (result.ok) return "sent";
    reasons.push(`email: ${result.reason}`);
    log(`email failed (${result.reason})`);
    return "failed";
  };

  const deliver = async (row: NotificationRow): Promise<Outcome | null> => {
    const claimedAt = new Date().toISOString();
    const { data: claimed, error: claimError } = await db
      .from("notifications")
      .update({ delivered_at: claimedAt })
      .eq("id", row.id)
      .is("delivered_at", null)
      .select("id");
    if (claimError) {
      log("could not claim a notification");
      return { push: "failed", email: "skipped", reasons: ["claim failed"] };
    }
    if (!claimed?.length) return null; // another run already has it

    const outcome: Outcome = { push: "skipped", email: "skipped", reasons: [] };
    try {
      const profile = profiles.get(row.user_id);
      const want = selectChannels(row, profile, channelConfig);
      const role = profile?.role ?? "customer";
      if (want.push) outcome.push = await pushTo(row, role, outcome.reasons!);
      if (want.email) outcome.email = await emailTo(row, role, outcome.reasons!);
    } catch {
      // Whatever went wrong, this row must not take the rest of the batch down with it.
      if (outcome.push !== "sent" && outcome.email !== "sent") {
        outcome.push = outcome.push === "skipped" ? "failed" : outcome.push;
        outcome.reasons!.push("internal error");
      }
      log("a notification could not be processed");
    }

    const decision = decideDelivery(outcome, row.created_at, now);
    if (!decision.delivered || decision.error) {
      const { error } = await db
        .from("notifications")
        .update({ delivered_at: decision.delivered ? claimedAt : null, delivery_error: decision.error })
        .eq("id", row.id);
      if (error) log("could not record a delivery result");
    }
    return outcome;
  };

  const outcomes = await pool(rows, CONCURRENCY, (row) =>
    deliver(row).catch((): Outcome => {
      log("a notification could not be processed");
      return { push: "failed", email: "skipped", reasons: ["internal error"] };
    }),
  );
  return summarize(outcomes.filter((o): o is Outcome => o !== null));
}
