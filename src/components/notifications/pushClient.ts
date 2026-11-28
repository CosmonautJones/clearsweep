"use client";

import { supabase } from "@/lib/supabase";
import { detectPushSupport, vapidKeyBytes, type PushSupport } from "@/lib/notify/inbox";

/** Decoded once; null hides every push control (key unset or malformed). */
export const VAPID_KEY = vapidKeyBytes(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);
export const PUSH_CONFIGURED = VAPID_KEY !== null;

export function pushSupport(): PushSupport {
  if (typeof window === "undefined") return "unsupported";
  const nav = navigator as Navigator & { standalone?: boolean };
  return detectPushSupport({
    hasServiceWorker: "serviceWorker" in navigator,
    hasPushManager: "PushManager" in window,
    hasNotification: "Notification" in window,
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone: nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true,
  });
}

export function pushPermission(): NotificationPermission | null {
  return typeof window !== "undefined" && "Notification" in window ? Notification.permission : null;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

/** The page's service worker, registering it when needed (development builds don't auto-register). */
async function registration(create: boolean): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (!existing) {
    if (!create) return null;
    await navigator.serviceWorker.register("/sw.js");
  }
  return withTimeout(navigator.serviceWorker.ready, 10_000, "The app is still getting ready. Try again in a moment.");
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  try {
    const reg = await registration(false);
    return (await reg?.pushManager?.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

async function save(sub: PushSubscription) {
  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!json.endpoint || !p256dh || !auth) throw new Error("This browser didn't return a usable subscription.");
  const { error } = await supabase().rpc("save_push_subscription", { p_endpoint: json.endpoint, p_p256dh: p256dh, p_auth: auth });
  if (error) throw error;
}

// The same browser can be handed between accounts (demo role switch, shared family phone): the
// subscription is re-saved once per account per page load so alerts follow whoever is signed in.
const synced = new Set<string>();
export async function syncSubscription(uid: string): Promise<void> {
  if (!PUSH_CONFIGURED || pushPermission() !== "granted") return;
  const sub = await currentSubscription();
  if (!sub) return;
  const key = `${uid}|${sub.endpoint}`;
  if (synced.has(key)) return;
  synced.add(key);
  try {
    await save(sub);
  } catch {
    synced.delete(key);
  }
}

/**
 * Asks for permission (must be called from a tap), subscribes and stores the subscription.
 * Resolves with the resulting permission; throws a readable Error when subscribing or saving fails.
 */
export async function enablePush(uid: string): Promise<NotificationPermission> {
  if (!VAPID_KEY) throw new Error("Notifications aren't set up yet.");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission;
  const reg = await registration(true);
  if (!reg?.pushManager) throw new Error("This browser can't show notifications.");
  let sub: PushSubscription;
  try {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: VAPID_KEY });
  } catch (e) {
    // A subscription made with an older key has to go before a new one can be created.
    if (!(e instanceof DOMException) || e.name !== "InvalidStateError") throw e;
    await (await reg.pushManager.getSubscription())?.unsubscribe();
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: VAPID_KEY });
  }
  try {
    await save(sub);
  } catch (e) {
    await sub.unsubscribe().catch(() => undefined);
    throw e;
  }
  synced.add(`${uid}|${sub.endpoint}`);
  return permission;
}

/** Stops alerts on this device. The server row is removed first; if that fails the push service's 410 cleans it up. */
export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  try {
    await supabase().rpc("delete_push_subscription", { p_endpoint: sub.endpoint });
  } catch {
    /* best effort */
  }
  await sub.unsubscribe();
}

/** For sign-out: never holds the user up for more than a couple of seconds, never throws. */
export async function disablePushQuietly(): Promise<void> {
  if (!PUSH_CONFIGURED) return;
  try {
    await withTimeout(disablePush(), 2500, "timeout");
  } catch {
    /* signing out matters more */
  }
}
