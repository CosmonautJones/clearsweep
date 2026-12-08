import type { SupabaseClient } from "@supabase/supabase-js";
import { sendNotification } from "web-push";
import type { Role } from "@/lib/types";
import { isDeliverableAddress, selectChannels, type NotificationRow } from "./channels";
import { emailLink, renderEmail } from "./email";
import { isAllowedPushEndpoint } from "./endpoints";
import { notificationPath } from "./paths";
import { PROVIDER_TIMEOUT_MS, sendEmail } from "./resend";
import { sendSms, smsText, type SmsConfig } from "./sms";
import { decideDelivery, isPermanentStatus, summarize, type ChannelResult, type DispatchSummary, type Outcome } from "./summary";

export const BATCH_SIZE = 50;
export const CONCURRENCY = 4;
/**
 * How long one request may keep sending. The route's platform limit is 60 s: after this no new
 * notification is started and the ones in flight are given up on, which leaves time to record
 * what happened.
 */
export const DISPATCH_BUDGET_MS = 45_000;
const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const PUSH_TTL_SECONDS = 24 * 60 * 60;

export interface DispatchConfig {
  /** Site origin used for email links, no trailing slash needed. */
  appUrl: string;
  vapid: { publicKey: string; privateKey: string; subject: string } | null;
  email: { apiKey: string; from: string } | null;
  /** Twilio (0.8). Absent or null: no texts are sent. */
  sms?: SmsConfig | null;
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
  sms_phone?: string | null;
  sms_consent_at?: string | null;
  sms_opted_out_at?: string | null;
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

/**
 * Runs `worker` over `items`, at most `limit` at a time, in order, until `stop()` says the time
 * is up: items not reached are never handed to the worker. Worker errors are the worker's job.
 */
async function pool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>, stop: () => boolean): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const run = async () => {
    while (next < items.length && !stop()) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results.filter(() => true); // drops the slots of items that were never reached
}

/** Resolves with `fallback` if `work` has not settled after `ms`. Never rejects. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
    work.then(
      (value) => (clearTimeout(timer), resolve(value)),
      () => (clearTimeout(timer), resolve(fallback)),
    );
  });
}

/**
 * Delivers up to 50 undelivered notifications from the last 24 hours, oldest first.
 *
 * Each row is claimed first (`delivered_at` set where it is still null) so two overlapping runs —
 * the insert trigger and the cron flush often fire together — never send the same push or email
 * twice. A row whose every attempted channel failed is released again (`delivered_at` back to
 * null, `delivery_error` set) until it is two hours old, unless the provider refused it for good.
 *
 * The whole run has a time budget. A row the run did not get to is never claimed, and a row
 * still being sent when the time is up is released, so the next run sends both.
 */
export async function runDispatch(
  db: SupabaseClient,
  config: DispatchConfig,
  now: Date = new Date(),
  options: { budgetMs?: number } = {},
): Promise<DispatchSummary> {
  const deadline = Date.now() + (options.budgetMs ?? DISPATCH_BUDGET_MS);
  const outOfTime = () => Date.now() >= deadline;

  // Prefer atomic crash-safe claiming via notify_claim_batch (migration 25); fall back to legacy
  // table query if running against an older schema or unit-test mock without rpc().
  let rows: NotificationRow[] = [];
  let usedAtomicClaim = false;
  if (typeof db.rpc === "function") {
    const claimedRpc = await db.rpc("notify_claim_batch", { p_limit: BATCH_SIZE });
    if (!claimedRpc.error && Array.isArray(claimedRpc.data)) {
      rows = claimedRpc.data as NotificationRow[];
      usedAtomicClaim = true;
    } else if (
      claimedRpc.error &&
      claimedRpc.error.code !== "PGRST202" &&
      claimedRpc.error.code !== "42883" &&
      !/could not find the function/i.test(claimedRpc.error.message ?? "")
    ) {
      throw new DispatchError("load notifications");
    }
  }
  if (!usedAtomicClaim) {
    const { data: rowData, error: rowError } = await db
      .from("notifications")
      .select("id,user_id,job_id,kind,title,body,channels,created_at")
      .is("delivered_at", null)
      .gte("created_at", new Date(now.getTime() - LOOKBACK_MS).toISOString())
      .order("created_at", { ascending: true })
      .limit(BATCH_SIZE);
    if (rowError) throw new DispatchError("load notifications");
    rows = (rowData ?? []) as NotificationRow[];
  }
  if (!rows.length) return summarize([]);

  const userIds = [...new Set(rows.map((r) => r.user_id))];
  const { data: profileData, error: profileError } = await db
    .from("profiles")
    // The text-message columns (migration 22) are only read when texts are configured, so this
    // code keeps working against a database that does not have them yet.
    .select(config.sms ? "id,role,notify_push,notify_email,sms_phone,sms_consent_at,sms_opted_out_at" : "id,role,notify_push,notify_email")
    .in("id", userIds);
  if (profileError) throw new DispatchError("load profiles");
  const profiles = new Map(((profileData as unknown as ProfileRow[] | null) ?? []).map((p) => [p.id, p]));

  const channelConfig = { push: !!config.vapid, email: !!config.email, sms: !!config.sms };
  const subscriptions = new Map<string, SubscriptionRow[]>();
  if (config.vapid) {
    const { data: subData, error: subError } = await db
      .from("push_subscriptions")
      .select("id,user_id,endpoint,p256dh,auth")
      .in("user_id", userIds);
    if (subError) throw new DispatchError("load subscriptions");
    // The server only ever calls a known push service. Anything else is not sent to and is removed.
    const blocked: string[] = [];
    for (const s of (subData as SubscriptionRow[] | null) ?? []) {
      if (!isAllowedPushEndpoint(s.endpoint)) blocked.push(s.id);
      else subscriptions.set(s.user_id, [...(subscriptions.get(s.user_id) ?? []), s]);
    }
    if (blocked.length) {
      const { error } = await db.from("push_subscriptions").delete().in("id", blocked);
      log(error ? "could not remove a push subscription with a disallowed endpoint" : `removed ${blocked.length} push subscription(s) with a disallowed endpoint`);
    }
  }

  // One admin lookup per recipient per run. `undefined` = the lookup itself failed.
  const addresses = new Map<string, Promise<string | null | undefined>>();
  const addressFor = (userId: string) => {
    let hit = addresses.get(userId);
    if (!hit) {
      hit = within(
        db.auth.admin.getUserById(userId).then(({ data, error }) => (error ? undefined : (data?.user?.email ?? null))),
        PROVIDER_TIMEOUT_MS,
        undefined,
      );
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
    // One person's devices are independent of each other: send to all of them at once.
    const results = await Promise.all(
      subs.map(async (sub): Promise<"sent" | "gone" | "rejected" | "failed"> => {
        try {
          await sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, {
            vapidDetails: vapid,
            TTL: PUSH_TTL_SECONDS,
            timeout: PROVIDER_TIMEOUT_MS,
          });
          return "sent";
        } catch (e) {
          const status = statusOf(e);
          if (status === 404 || status === 410) {
            // The browser dropped this subscription: forget it so it isn't tried again.
            subscriptions.set(row.user_id, (subscriptions.get(row.user_id) ?? []).filter((s) => s.id !== sub.id));
            const { error } = await db.from("push_subscriptions").delete().eq("id", sub.id);
            if (error) log("could not remove an expired push subscription");
            return "gone";
          }
          reasons.push(`push: ${status ?? "error"}`);
          log(`push failed (${status ?? "no status"})`);
          return isPermanentStatus(status) ? "rejected" : "failed";
        }
      }),
    );
    if (results.includes("sent")) return "sent";
    if (results.includes("failed")) return "failed";
    if (results.includes("rejected")) return "rejected";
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
    // A refused request (bad address, unverified sender, wrong key) fails the same way every time.
    return isPermanentStatus(/^\d{3}$/.test(result.reason) ? Number(result.reason) : null) ? "rejected" : "failed";
  };

  const smsTo = async (row: NotificationRow, reasons: string[]): Promise<ChannelResult> => {
    const sms = config.sms;
    const phone = profiles.get(row.user_id)?.sms_phone;
    if (!sms || !phone) return "skipped";
    const result = await sendSms(sms, phone, smsText(row.title, row.body));
    if (result.ok) return "sent";
    reasons.push(`sms: ${result.reason}`);
    log(`sms failed (${result.reason})`);
    if (result.unsubscribed) {
      // They replied STOP to the number: record it so nothing is texted to them again.
      const { error } = await db.from("profiles").update({ sms_opted_out_at: new Date().toISOString() }).eq("id", row.user_id);
      if (error) log("could not record a text opt-out");
      const p = profiles.get(row.user_id);
      if (p) p.sms_opted_out_at = new Date().toISOString();
    }
    return result.retryable ? "failed" : "rejected";
  };

  const deliver = async (row: NotificationRow): Promise<Outcome | null> => {
    if (outOfTime()) {
      if (usedAtomicClaim) {
        await db.rpc("notify_finish", { p_id: row.id, p_delivered: false, p_error: null });
      }
      return null;
    }
    const claimedAt = new Date().toISOString();
    if (!usedAtomicClaim) {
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
    }

    const profile = profiles.get(row.user_id);
    const want = selectChannels(row, profile, channelConfig);
    const role = profile?.role ?? "customer";
    // Written by the sends as they finish; copied when the row is settled, so a send that
    // answers after the time is up cannot change what was recorded.
    const live = {
      push: "skipped" as ChannelResult,
      email: "skipped" as ChannelResult,
      sms: "skipped" as ChannelResult,
      reasons: [] as string[],
      pushDone: !want.push,
      emailDone: !want.email,
      smsDone: !want.sms,
    };
    const sends = (async () => {
      if (want.push) {
        live.push = await pushTo(row, role, live.reasons);
        live.pushDone = true;
      }
      if (want.email && !outOfTime()) {
        live.email = await emailTo(row, role, live.reasons);
        live.emailDone = true;
      }
      if (want.sms && !outOfTime()) {
        live.sms = await smsTo(row, live.reasons);
        live.smsDone = true;
      }
    })().then(
      () => "done" as const,
      () => "error" as const,
    );
    const end = await within<"done" | "error" | "time">(sends, deadline - Date.now(), "time");
    const outcome: Outcome = { push: live.push, email: live.email, ...(want.sms ? { sms: live.sms } : {}), reasons: [...live.reasons] };
    if (end !== "done" || !live.pushDone || !live.emailDone || !live.smsDone) {
      // Out of time, or something unexpected: a channel that was wanted and did not finish counts
      // as failed, so the row is released for the next run unless something already got through.
      const why = end === "error" ? "internal error" : "out of time";
      if (!live.pushDone) {
        outcome.push = "failed";
        outcome.reasons!.push(`push: ${why}`);
      }
      if (!live.emailDone) {
        outcome.email = "failed";
        outcome.reasons!.push(`email: ${why}`);
      }
      if (!live.smsDone) {
        // Not retried: a text that was in flight may have been delivered.
        outcome.sms = "rejected";
        outcome.reasons!.push(`sms: ${why}`);
      }
      log(end === "error" ? "a notification could not be processed" : "ran out of time while sending a notification");
    }

    const decision = decideDelivery(outcome, row.created_at, now);
    if (usedAtomicClaim) {
      const { error } = await db.rpc("notify_finish", {
        p_id: row.id,
        p_delivered: decision.delivered,
        p_error: decision.error,
      });
      if (error) log("could not record a delivery result");
    } else if (!decision.delivered || decision.error) {
      const { error } = await db
        .from("notifications")
        .update({ delivered_at: decision.delivered ? claimedAt : null, delivery_error: decision.error })
        .eq("id", row.id);
      if (error) log("could not record a delivery result");
    }
    return outcome;
  };

  const outcomes = await pool(
    rows,
    CONCURRENCY,
    (row) =>
      deliver(row).catch((): Outcome => {
        log("a notification could not be processed");
        return { push: "failed", email: "skipped", reasons: ["internal error"] };
      }),
    outOfTime,
  );
  return summarize(outcomes.filter((o): o is Outcome => o !== null));
}
