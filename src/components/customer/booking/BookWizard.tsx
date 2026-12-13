"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, BellRing, Bot, CalendarCheck, Info } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card, ErrorNote, PageLoader } from "@/components/ui";
import { SimulatedCheckout, type CheckoutLine } from "@/components/checkout/SimulatedCheckout";
import { LazyStripeCheckout } from "@/components/checkout/lazy";
import { completeCheckout, findLocationToken } from "@/lib/payments/client";
import { MESSAGES } from "@/lib/payments/failures";
import type { CheckoutBooking } from "@/lib/payments/contract";
import { POLL_DELAYS_MS, REDIRECT_FAILED, chargeCents, dropsRequest, redirectFailed, stripStripeParams } from "@/lib/payments/checkoutMachine";
import { tokenExpiry, tokenNeedsRefresh } from "@/lib/payments/locationToken";
import { BEING_SET_UP, PICK_ADDRESS_AGAIN } from "@/lib/payments/mode";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";
import { supabase } from "@/lib/supabase";
import { demoGeocode } from "@/lib/geo";
import { saveEntryNotesAfterBooking } from "@/lib/jobAccess";
import { IS_DEMO } from "@/lib/mode";
import { errMsg, money, pct } from "@/lib/format";
import { num, type BookingType, type Condition, type Flooring, type PlanId, type RoomType, type ServiceTier } from "@/lib/types";
import { useSubscriptionPlans } from "../data";
import { ActionBar, ActionBarSpacer } from "./ActionBar";
import { Notice } from "./Controls";
import { HomeProfileStep, tiersFor, type HomeForm } from "./HomeProfileStep";
import { PlanStep } from "./PlanStep";
import { MAX_ROOMS, RoomScopeStep, newRoom, toRoomDrafts, type RoomForm } from "./RoomScopeStep";
import { StepIndicator } from "./StepIndicator";
import {
  dayKey,
  TIME_WINDOWS,
  firstOpenWindow,
  nextDays,
  windowAvailable,
  windowISO,
  type WindowKey,
} from "@/lib/schedule";
import { dayFromKey } from "@/lib/monthGrid";
import { TimeEstimateStep } from "./TimeEstimateStep";
import { draftPrefix, readDraft, saveDraft, type BookingDraft } from "./draft";
import { useQuote, type QuoteInput } from "./useQuote";
import { dayKeyOf, type AssistPrefill } from "@/lib/assistant/link";
import { starterRooms } from "../rooms";

type StepId = "home" | "plan" | "rooms" | "time";

function outOfAreaMessage(maxMiles: number | undefined) {
  return maxMiles != null && maxMiles > 0
    ? `We don't serve this address yet — we cover up to ${maxMiles} miles from our hub.`
    : "We don't serve this address yet.";
}
const STEP_LABEL: Record<StepId, string> = { home: "Your home", plan: "Plan", rooms: "Room photos", time: "Time & price" };
const BOOKING_TYPES: BookingType[] = ["baseline_deep", "one_time", "subscription_maintenance", "credit_deep"];
const PLAN_IDS: PlanId[] = ["essential", "plus", "premium"];

/**
 * 1.10.0: what a booking link from a customer's AI assistant asks for, in the wizard's own terms.
 * A first clean (deep or move-out) is the Baseline Deep Clean for a new customer and a one-time clean
 * for a returning one; maintenance needs a plan (the usual notice explains when it isn't open).
 */
function assistBookingType(a: AssistPrefill, hasBaseline: boolean): BookingType {
  if (a.service === "maintenance") return "subscription_maintenance";
  return hasBaseline ? "one_time" : "baseline_deep";
}
const ASSIST_TIER: Record<AssistPrefill["service"], ServiceTier> = { deep: "deep", move_out: "move_out", maintenance: "standard" };

export function BookWizard({ assist = null, assistCode = "" }: { assist?: AssistPrefill | null; assistCode?: string } = {}) {
  const { profile, session, refreshProfile } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { plans, error: plansError } = useSubscriptionPlans();
  // simulated (the demo, and any database not switched over) · stripe · unavailable; null while loading.
  const payMode = usePaymentsMode();
  // The wizard's own query string: Stripe adds parameters when it sends a customer back after a redirect.
  const ownParams = stripStripeParams(params.toString());

  // ---- what this customer may book ----
  const hasBaseline = !!profile?.baseline_job_id;
  const planActive = profile?.subscription_status === "active" && !!profile?.subscription_plan;
  const credits = num(profile?.clean_credits);
  const available = useMemo<BookingType[]>(() => {
    if (!hasBaseline) return ["baseline_deep"];
    const out: BookingType[] = [];
    if (planActive) out.push("subscription_maintenance");
    if (planActive && credits >= 1) out.push("credit_deep");
    out.push("one_time");
    return out;
  }, [hasBaseline, planActive, credits]);

  const requested = (assist ? assistBookingType(assist, hasBaseline) : params.get("type")) as BookingType | null;
  // AppShell mounts the wizard after the authenticated customer and profile are available.
  // An assistant's link keeps its own draft, apart from the plain booking screen's.
  const draftKey = `${draftPrefix}${session?.user.id}:${assist ? `assist/${assistCode}:` : ""}${ownParams}`;
  const [stored] = useState(() => readDraft(draftKey));
  const [saved] = useState(() => stored && available.includes(stored.type) ? stored : null);
  const [recovering, setRecovering] = useState(!!stored?.request);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  // Stripe sent the customer back from a bank page saying the payment was refused.
  const [cameBackFailed] = useState(() => redirectFailed(params.toString()));
  // Stripe mode: the bank is still settling a payment made before this page loaded.
  const [recoveryWait, setRecoveryWait] = useState<null | "processing" | "pending">(null);
  const [earlierBooking, setEarlierBooking] = useState<string | null>(null);
  const [bookingType, setBookingType] = useState<BookingType>(() =>
    saved?.type ?? (requested && available.includes(requested) ? requested : available[0]),
  );
  const notice = useMemo(() => {
    if (!requested || !BOOKING_TYPES.includes(requested) || available.includes(requested)) return null;
    if (!hasBaseline)
      return "New clients start with a Baseline Deep Clean: it sets the photo standard every later clean is checked against.";
    if (requested === "baseline_deep") return "Your baseline is already set, so pick any clean below.";
    if (requested === "credit_deep") return planActive ? "You have no deep-clean credits left." : "Deep-clean credits come with a plan.";
    return "Maintenance cleans need an active plan. You can still book a one-time clean.";
  }, [requested, available, hasBaseline, planActive]);

  const [tier, setTier] = useState<ServiceTier>(() => {
    const t = (assist ? ASSIST_TIER[assist.service] : params.get("tier")) as ServiceTier | null;
    const allowed = tiersFor(bookingType);
    return saved && allowed.includes(saved.tier) ? saved.tier : t && allowed.includes(t) ? t : allowed[0];
  });
  const [plan, setPlan] = useState<PlanId | null>(() => {
    const p = params.get("plan") as PlanId | null;
    return saved ? saved.plan : p && PLAN_IDS.includes(p) ? p : null;
  });

  const [home, setHome] = useState<HomeForm>(() => saved?.home ?? ({
    address: profile?.address ?? "",
    // The address on file was located when it was first booked, so it doesn't need picking again.
    lat: profile?.address && profile.lat != null && profile.lng != null ? num(profile.lat) : null,
    lng: profile?.address && profile.lat != null && profile.lng != null ? num(profile.lng) : null,
    sqft: profile?.home_sqft ? num(profile.home_sqft) : 1200,
    bedrooms: profile?.home_bedrooms != null ? num(profile.home_bedrooms) : 2,
    bathrooms: profile?.home_bathrooms != null ? num(profile.home_bathrooms) : 1,
    flooring: (profile?.home_flooring ?? []) as Flooring[],
    condition: "moderate" as Condition,
    // What the assistant said about the home (never the address: the customer adds or confirms that).
    ...(assist ? { ...assist.home, flooring: [...assist.home.flooring] as Flooring[] } : {}),
  }));
  const [rooms, setRooms] = useState<RoomForm[]>(saved?.rooms ?? []);
  const [layoutNotes, setLayoutNotes] = useState(saved?.notes ?? profile?.default_layout_notes ?? "");
  const [entryNotes, setEntryNotes] = useState(saved?.entry ?? profile?.default_entry_notes ?? "");
  const [prefilled, setPrefilled] = useState(false);
  const [seeded, setSeeded] = useState(false);
  const days = useMemo(() => nextDays(14), []);
  // Default to the first window a full day out, so the first estimate isn't a rush price.
  const [initial] = useState(() => {
    if (saved) {
      // A day picked in the month calendar is beyond the strip: rebuild it from its key.
      const restored = days.find(d => dayKey(d) === saved.day) ?? dayFromKey(saved.day);
      const slot = TIME_WINDOWS.find(w => w.key === saved.win);
      if (restored && slot && windowAvailable(restored, slot)) return { day: restored, win: slot.key };
      // An expired date must be chosen again before checkout.
      return { day: null, win: null };
    }
    // The time the assistant asked for, when it can still be booked; otherwise the usual default.
    if (assist?.slot) {
      const asked = dayFromKey(dayKeyOf(assist.slot.date));
      const slot = TIME_WINDOWS.find(w => w.key === assist.slot?.window);
      if (asked && slot && windowAvailable(asked, slot)) return { day: asked, win: slot.key as WindowKey };
    }
    const later = new Date(Date.now() + 24 * 3_600_000);
    for (const d of days) {
      const w = TIME_WINDOWS.find((x) => windowAvailable(d, x, later));
      if (w) return { day: d, win: w.key as WindowKey };
    }
    const d = days.find((x) => firstOpenWindow(x)) ?? null;
    return { day: d, win: d ? firstOpenWindow(d) : null };
  });
  const [day, setDay] = useState<Date | null>(initial.day);
  const [win, setWin] = useState<WindowKey | null>(initial.win);
  const [stepIdx, setStepIdx] = useState(saved?.step ?? 0);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checkoutKey = useRef<string | null>(saved?.request ?? null);
  const bookedId = useRef<string | null>(null);

  // If the customer edits their booking details after closing checkout, mint a fresh request_id
  // so modified parameters never collide with an earlier checkout session.
  const quoteSig = JSON.stringify({
    bookingType,
    tier,
    plan,
    addr: home.address,
    sqft: home.sqft,
    beds: home.bedrooms,
    baths: home.bathrooms,
    cond: home.condition,
    day: day ? dayKey(day) : null,
    win,
    rc: rooms.length,
  });
  const lastCheckoutSig = useRef<string | null>(null);
  useEffect(() => {
    if (checkoutOpen) {
      lastCheckoutSig.current = quoteSig;
    } else if (lastCheckoutSig.current && lastCheckoutSig.current !== quoteSig) {
      checkoutKey.current = null;
      lastCheckoutSig.current = null;
    }
  }, [checkoutOpen, quoteSig]);

  const leaving = useRef(false);
  const draft: BookingDraft = useMemo(() => ({
    type: bookingType, tier, plan, home, rooms, notes: layoutNotes, entry: entryNotes, day: day ? dayKey(day) : null, win, step: stepIdx,
    request: checkoutKey.current,
  }), [bookingType, tier, plan, home, rooms, layoutNotes, entryNotes, day, win, stepIdx]);
  useEffect(() => {
    // The request id lives in a ref: read it now, so an id dropped after a changed quote isn't written back.
    if (!leaving.current && !recovering) saveDraft(draftKey, { ...draft, request: checkoutKey.current });
  }, [draftKey, draft, recovering]);

  // A checkout may have committed just before a reload or a lost response.
  useEffect(() => {
    if (!stored?.request || !session?.user.id || !payMode) return;
    const request = stored.request;
    let alive = true;
    const booked = async (jobId: string) => {
      leaving.current = true;
      // The booking went through but the page never heard back: its entry instructions still need saving.
      await saveEntryNotesAfterBooking(jobId, stored.entry ?? "");
      if (!alive) return;
      saveDraft(draftKey, null);
      router.replace(`/customer/jobs/${jobId}`);
    };
    const recover = async () => {
      try {
        const { data, error } = await supabase().from("jobs").select("id")
          .eq("customer_id", session.user.id).eq("booking_request_id", request).maybeSingle();
        if (!alive) return;
        if (error) throw error;
        if (data) return await booked(data.id);
        if (payMode !== "stripe") return setRecovering(false);

        // Real payments: the card may have been charged without the booking being written yet.
        // Ask the server to finish before anything can start a second payment.
        let r = await completeCheckout(request);
        for (const delay of POLL_DELAYS_MS) {
          if (r.kind !== "processing" || !alive) break;
          setRecoveryWait("processing");
          await new Promise((done) => setTimeout(done, delay));
          const next = await completeCheckout(request);
          if (!(next.kind === "error" && (next.code === "network" || next.code === "temporary"))) r = next;
        }
        if (!alive) return;
        if (r.kind === "booked") return await booked(r.jobId);
        if (r.kind === "processing") return setRecoveryWait("pending");
        if (r.code === "network" || r.code === "temporary" || r.code === "auth") throw new Error(r.message);
        if (r.code === "earlier_booking" && r.jobId) {
          leaving.current = true;
          saveDraft(draftKey, null);
          setEarlierBooking(r.jobId);
        } else if (dropsRequest(r, "complete")) {
          // That request id is finished: the next payment starts a new one. Say what happened to the money.
          checkoutKey.current = null;
          setError(r.message);
        } else if (r.code !== "not_paid") {
          // A refusal we can't read, about a payment that may exist: never invite a second one.
          throw new Error(r.message);
        } else if (cameBackFailed) {
          setError(REDIRECT_FAILED);
        }
        // Not paid (or no such checkout): carry on; paying reuses the same request id.
        setRecoveryWait(null);
        setRecovering(false);
      } catch (error) {
        if (alive) setRecoveryError(errMsg(error));
      }
    };
    void recover();
    return () => { alive = false; };
  }, [draftKey, router, stored, session?.user.id, recoveryAttempt, payMode, cameBackFailed]);

  // Back from a Stripe redirect: drop its parameters once the draft has been found under the clean key.
  useEffect(() => {
    if (recovering || ownParams === params.toString()) return;
    router.replace(ownParams ? `${pathname}?${ownParams}` : pathname, { scroll: false });
  }, [recovering, ownParams, params, pathname, router]);

  const steps: StepId[] = bookingType === "baseline_deep" ? ["home", "plan", "rooms", "time"] : ["home", "rooms", "time"];
  const step = steps[Math.min(stepIdx, steps.length - 1)];

  // ---- new client with a baseline already booked? (server rejects a second one) ----
  const uid = session?.user.id;
  const [openBaseline, setOpenBaseline] = useState<string | null | undefined>(hasBaseline ? null : undefined);
  useEffect(() => {
    if (hasBaseline || !uid) {
      setOpenBaseline(null);
      return;
    }
    let alive = true;
    supabase()
      .from("jobs")
      .select("id")
      .eq("customer_id", uid)
      .eq("booking_type", "baseline_deep")
      .not("status", "in", "(cancelled,completed)")
      .limit(1)
      .then(({ data }) => alive && setOpenBaseline((data as { id: string }[] | null)?.[0]?.id ?? null));
    return () => {
      alive = false;
    };
  }, [hasBaseline, uid]);

  // ---- returning clients: prefill rooms (names, types & baseline reference photos) from the baseline job ----
  const baselineId = profile?.baseline_job_id ?? null;
  const prefillTried = useRef(!!saved);
  useEffect(() => {
    if (!baselineId || prefillTried.current) return;
    prefillTried.current = true;
    supabase()
      .from("job_rooms")
      .select("room_name, room_type, sort_order, crew_after_photo_url, customer_photo_url")
      .eq("job_id", baselineId)
      .order("sort_order")
      .then(({ data }) => {
        if (!data?.length) return;
        const out: RoomForm[] = [];
        for (const r of (data as { room_name: string; room_type: RoomType | null; crew_after_photo_url?: string | null; customer_photo_url?: string | null }[]).slice(0, MAX_ROOMS)) {
          const item = newRoom(r.room_name, r.room_type ?? "other", out.map((o) => o.room_name));
          // Reuse baseline photo by default so repeat customers can book in seconds (or tap Retake for any changed room).
          const basePhoto = r.crew_after_photo_url || r.customer_photo_url || null;
          if (basePhoto) item.customer_photo_url = basePhoto;
          out.push(item);
        }
        setRooms((prev) => (prev.length ? prev : out));
        setPrefilled(true);
      });
  }, [baselineId]);

  // ---- location ----
  const addr = home.address.trim();
  const coords = useMemo<[number, number] | null>(() => {
    if (addr.length < 5) return null;
    if (IS_DEMO && profile?.address && profile.address.trim() === addr && profile.lat != null && profile.lng != null)
      return [num(profile.lat), num(profile.lng)];
    if (home.lat != null && home.lng != null) return [home.lat, home.lng];
    // Live: an address only counts once it has been picked from the suggestions.
    return IS_DEMO ? demoGeocode(addr) : null;
  }, [addr, home.lat, home.lng, profile?.address, profile?.lat, profile?.lng]);

  const winDef = TIME_WINDOWS.find((w) => w.key === win);
  const timeOk = !!day && !!winDef && windowAvailable(day, winDef);
  const iso = day && win ? windowISO(day, win) : null;

  // ---- live server quote ----
  const quoteInput: QuoteInput | null = coords
    ? {
        p_booking_type: bookingType,
        p_tier: tier,
        p_sqft: Math.round(home.sqft),
        p_bedrooms: Math.round(home.bedrooms),
        p_bathrooms: home.bathrooms,
        p_flooring: home.flooring,
        p_condition: home.condition,
        p_lat: coords[0],
        p_lng: coords[1],
        p_scheduled_window: iso?.start ?? null,
        p_plan: bookingType === "baseline_deep" ? plan : null,
      }
    : null;
  const { quote, loading: quoteLoading, error: quoteError, retry: refreshQuote } = useQuote(quoteInput);

  // ---- validation ----
  const missingPhotos = rooms.filter((r) => !r.customer_photo_url).length;
  const unnamed = rooms.some((r) => !r.room_name.trim());
  // `serviceable` is absent on databases without the service-area rule: treat that as inside the area.
  const outOfArea = quote?.serviceable === false ? outOfAreaMessage(quote.max_service_miles) : null;
  // Real payments: the server takes the address from its own signed token, so one must be on hand.
  const needsToken = payMode === "stripe";
  // The server answered for this exact address without a signature: its signing isn't set up, so
  // picking again can never help. Say "being set up" instead of asking forever.
  const [signingOff, setSigningOff] = useState(false);
  // An address that came without a token (the one on file, an older draft) is signed once, quietly.
  const [signing, setSigning] = useState(false);
  const signTried = useRef<string | null>(null);
  const lat = coords?.[0];
  const lng = coords?.[1];
  useEffect(() => {
    if (!needsToken || lat == null || lng == null || home.location_token) return;
    const key = `${addr}|${lat}|${lng}`;
    if (signTried.current === key) return;
    signTried.current = key;
    let alive = true;
    setSigning(true);
    void findLocationToken({ address: addr, lat, lng }).then((found) => {
      if (!alive) return;
      setSigning(false);
      setSigningOff(found.kind === "unsigned");
      // Only if the address is still the one we asked about.
      if (found.kind === "token") setHome((h) => (h.address.trim() === addr && !h.location_token ? { ...h, lat, lng, location_token: found.token } : h));
    });
    return () => {
      alive = false;
      setSigning(false);
    };
  }, [needsToken, addr, lat, lng, home.location_token]);
  const tokenMissing = needsToken && !!coords && !home.location_token;
  const bookingOff = payMode === "unavailable" || (needsToken && signingOff && tokenMissing);
  const ok: Record<StepId, boolean> = {
    home: !!coords && !outOfArea && !tokenMissing,
    plan: !outOfArea,
    // Photos help the cleaner but are optional: a missing one never blocks booking.
    rooms: rooms.length > 0 && !unnamed && !outOfArea,
    time: timeOk && !!quote && !quoteLoading && !quoteError && !outOfArea,
  };
  // With real cards an amount under Stripe's minimum is waived, so it is never promised as due.
  const dueToday = !quote ? 0 : payMode === "stripe" ? chargeCents(quote.deposit) / 100 : quote.deposit;
  const hint =
    step === "home" && !coords
      ? IS_DEMO || !addr
        ? "Enter the address to clean"
        : "Choose your address from the suggestions"
      : bookingOff && (step === "time" || signingOff)
        ? BEING_SET_UP
      : tokenMissing
        ? signing ? "Checking your address…" : PICK_ADDRESS_AGAIN
      : outOfArea
        ? outOfArea
      : step === "rooms" && rooms.length === 0
        ? "Add at least one room"
        : step === "rooms" && unnamed
            ? "Give every room a name"
            : step === "rooms" && missingPhotos > 0
              ? `${missingPhotos} room${missingPhotos === 1 ? "" : "s"} without a photo (optional)`
            : step === "time" && !timeOk
              ? "Pick a day and arrival window"
              : quoteError
                ? quoteError
                : quote
                  ? `Est. total ${money(quote.total)}${dueToday > 0 ? ` · ${money(dueToday)} due today` : ""}`
                  : null;

  const go = (i: number) => {
    setError(null);
    // First visit to the rooms step: start from the bed and bath counts given on step 1.
    if (steps[i] === "rooms" && rooms.length === 0 && !prefilled) {
      const seeded: RoomForm[] = [];
      for (const r of starterRooms(home.bedrooms, home.bathrooms, MAX_ROOMS))
        seeded.push(newRoom(r.name, r.type, seeded.map((o) => o.room_name)));
      setRooms((prev) => (prev.length ? prev : seeded));
      setSeeded(true);
    }
    setStepIdx(i);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const chooseType = (t: BookingType) => {
    setBookingType(t);
    const allowed = tiersFor(t);
    setTier((cur) => (allowed.includes(cur) ? cur : allowed[0]));
  };

  const onDay = (d: Date) => {
    setDay(d);
    const current = TIME_WINDOWS.find((w) => w.key === win);
    if (!current || !windowAvailable(d, current)) setWin(firstOpenWindow(d));
  };

  const typeBlurb = (t: BookingType) => {
    const p = plans?.find((x) => x.id === profile?.subscription_plan);
    if (t === "subscription_maintenance")
      return p ? `${p.label} plan · ${pct(p.maintenance_discount)} off, checked against your baseline` : "Plan discount, checked against your baseline";
    if (t === "credit_deep") return `Spend 1 of your ${credits} credit${credits === 1 ? "" : "s"}: the clean itself is $0`;
    return "Any tier, whenever you need it";
  };

  const confirmBooking = async (cardLast4: string) => {
    if (!coords || !iso || !quote) throw new Error("Pick a time first");
    setError(null);
    checkoutKey.current ??= crypto.randomUUID();
    saveDraft(draftKey, { ...draft, request: checkoutKey.current });
    const { data, error: rpcError } = await supabase().rpc("confirm_clean", {
      p_request_id: checkoutKey.current,
      p_expected_total: quote.total,
      p_expected_deposit: quote.deposit,
      p_expected_cancel_hours: quote.cancel_free_hours,
      p_booking_type: bookingType,
      p_tier: tier,
      p_address: addr,
      p_lat: coords[0],
      p_lng: coords[1],
      p_sqft: Math.round(home.sqft),
      p_bedrooms: Math.round(home.bedrooms),
      p_bathrooms: home.bathrooms,
      p_flooring: home.flooring,
      p_condition: home.condition,
      p_scheduled_window: iso.start,
      p_scheduled_end: iso.end,
      p_layout_notes: layoutNotes.trim() || null,
      p_rooms: toRoomDrafts(rooms),
      p_plan: bookingType === "baseline_deep" ? plan : null,
      p_card_last4: cardLast4,
    });
    if (rpcError || !data) {
      if (rpcError?.code === "CS004" && rpcError.details) {
        leaving.current = true;
        await saveEntryNotesAfterBooking(rpcError.details, entryNotes);
        saveDraft(draftKey, null);
        setCheckoutOpen(false);
        setEarlierBooking(rpcError.details);
      }
      if (rpcError?.code === "CS001" || rpcError?.code === "CS005") {
        setCheckoutOpen(false);
        refreshQuote();
      }
      const msg = rpcError?.code === "CS005" ? outOfAreaMessage(quote.max_service_miles) : errMsg(rpcError ?? "Booking failed");
      setError(msg);
      throw new Error(msg);
    }
    leaving.current = true;
    bookedId.current = String(data);
    // The clean is booked whatever happens here. If this fails, the clean's page offers the text again.
    await saveEntryNotesAfterBooking(bookedId.current, entryNotes);
    saveDraft(draftKey, null);
    void refreshProfile();
    // Let the success animation play, then jump to the live tracker.
    setTimeout(() => {
      if (bookedId.current) router.replace(`/customer/jobs/${bookedId.current}`);
    }, 1100);
  };

  const closeCheckout = () => {
    if (bookedId.current) router.replace(`/customer/jobs/${bookedId.current}`);
    else setCheckoutOpen(false);
  };

  // ---- real payments (Stripe mode): the sheet drives start → confirm → complete; these keep the wizard in step ----
  const ensureRequest = () => {
    checkoutKey.current ??= crypto.randomUUID();
    // Stored before any money can move, so a reload or a lost answer resumes this checkout instead of starting another.
    saveDraft(draftKey, { ...draft, request: checkoutKey.current });
    return checkoutKey.current;
  };
  const dropRequest = () => {
    checkoutKey.current = null;
    saveDraft(draftKey, { ...draft, request: null });
  };
  const buildBooking = (): CheckoutBooking | null =>
    !iso || !quote
      ? null
      : {
          expected_total: quote.total,
          expected_deposit: quote.deposit,
          expected_cancel_hours: quote.cancel_free_hours,
          booking_type: bookingType,
          tier,
          sqft: Math.round(home.sqft),
          bedrooms: Math.round(home.bedrooms),
          bathrooms: home.bathrooms,
          flooring: home.flooring,
          condition: home.condition,
          scheduled_window: iso.start,
          scheduled_end: iso.end,
          layout_notes: layoutNotes.trim() || null,
          rooms: toRoomDrafts(rooms),
          plan: bookingType === "baseline_deep" ? plan : null,
        };
  /** The signed address token, renewed when it is about to lapse (they last 30 minutes; photos can take longer). */
  const getLocationToken = async (): Promise<string | null> => {
    const current = home.location_token ?? null;
    if (!tokenNeedsRefresh(current)) return current;
    const found = coords ? await findLocationToken({ address: addr, lat: coords[0], lng: coords[1] }) : null;
    if (found?.kind === "token") {
      setHome((h) => ({ ...h, location_token: found.token }));
      return found.token;
    }
    const exp = tokenExpiry(current);
    return current && (exp == null || exp > Date.now()) ? current : null;
  };
  const stripeBooked = async (jobId: string) => {
    leaving.current = true;
    bookedId.current = jobId;
    // The clean is booked whatever happens here. If this fails, the clean's page offers the text again.
    await saveEntryNotesAfterBooking(jobId, entryNotes);
    saveDraft(draftKey, null);
    void refreshProfile();
    setTimeout(() => {
      if (bookedId.current) router.replace(`/customer/jobs/${bookedId.current}`);
    }, 1100);
  };
  const stripeDone = () => router.replace(bookedId.current ? `/customer/jobs/${bookedId.current}` : "/customer/jobs");
  const changeAddress = () => {
    setCheckoutOpen(false);
    // Unsigned: the address field asks for a fresh pick from the suggestions.
    setHome((h) => ({ ...h, location_token: null }));
    refreshQuote();
    go(0);
  };
  const earlier = async (jobId: string) => {
    leaving.current = true;
    await saveEntryNotesAfterBooking(jobId, entryNotes);
    saveDraft(draftKey, null);
    setCheckoutOpen(false);
    setEarlierBooking(jobId);
  };

  if (recovering && recoveryError) {
    return (
      <Card className="space-y-3 p-5">
        <h1 className="text-xl font-bold">Check your last booking</h1>
        <p>We couldn’t verify whether checkout finished.</p>
        <ErrorNote>{recoveryError}</ErrorNote>
        {recoveryError === MESSAGES.auth && (
          <Link href="/login" className="flex h-11 w-full items-center justify-center rounded-full bg-surface-2 text-[15px] font-semibold text-ink hover:bg-line">
            {MESSAGES.signIn}
          </Link>
        )}
        <Button onClick={() => { setRecoveryError(null); setRecoveryAttempt(n => n + 1); }}>Check again</Button>
      </Card>
    );
  }
  if (recovering && recoveryWait) {
    const waiting = recoveryWait === "processing";
    return (
      <Card className="space-y-3 p-5 text-center">
        <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-amber-100 text-amber-700">
          <BellRing className="h-7 w-7" />
        </span>
        <h1 className="text-xl font-bold">{waiting ? "Finishing your booking…" : "We'll confirm by notification"}</h1>
        <p role="status" className="text-sm text-ink-2">
          {waiting
            ? "Your bank is still processing your payment. This can take up to a minute."
            : "Your payment is still being processed by your bank. As soon as it clears we'll book your clean and send you a notification. You don't need to pay again."}
        </p>
        {!waiting && (
          <div className="flex flex-col gap-2">
            <Button variant="secondary" full onClick={() => { setRecoveryWait(null); setRecoveryAttempt(n => n + 1); }}>
              Check again
            </Button>
            <Link href="/customer/jobs" className="flex h-11 w-full items-center justify-center rounded-full bg-brand px-3 text-[15px] font-semibold text-white hover:bg-brand-dark">
              My Cleans
            </Link>
          </div>
        )}
      </Card>
    );
  }
  if (recovering || !payMode || !profile || openBaseline === undefined) return <PageLoader />;
  if (earlierBooking) {
    return (
      <Card className="space-y-3 p-5">
        <h1 className="text-xl font-bold">Your earlier booking is confirmed</h1>
        <p>The changes you just made weren’t charged. Open your booking to see its address, time and receipt.</p>
        <Link href={`/customer/jobs/${earlierBooking}`} className="font-bold text-brand underline">View booking</Link>
      </Card>
    );
  }

  if (openBaseline) {
    return (
      <Card className="mt-2 space-y-3 p-5 text-center">
        <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-brand-soft text-brand">
          <CalendarCheck className="h-7 w-7" />
        </span>
        <p className="text-xl font-extrabold">Your Baseline Deep Clean is booked</p>
        <p className="text-sm text-ink-2">
          After walk-through approval, your baseline is locked and you can book maintenance and one-time cleans.
        </p>
        <Link
          href={`/customer/jobs/${openBaseline}`}
          className="flex h-12 items-center justify-center gap-2 rounded-full bg-brand font-bold text-white hover:bg-brand-dark"
        >
          Track it <ArrowRight className="h-4 w-4" />
        </Link>
      </Card>
    );
  }

  const checkoutLines: CheckoutLine[] = quote
    ? [
        ...quote.lines,
        { label: "Clean total", amount: quote.total, muted: true },
        {
          label: dueToday === 0 && quote.deposit > 0 ? "Due today (deposit under $0.50 waived)" : `Due today (${pct(quote.deposit_pct)} deposit)`,
          amount: dueToday,
        },
        { label: "Balance on approval or when the review window expires", amount: Math.max(0, quote.total - dueToday), muted: true },
      ]
    : [];

  return (
    <div>
      <StepIndicator
        steps={steps.map((s) => STEP_LABEL[s])}
        current={Math.min(stepIdx, steps.length - 1)}
        onJump={(i) => go(i)}
        backLabel={stepIdx === 0 ? "Cancel" : "Back"}
        onBack={() => {
          if (stepIdx > 0) return go(stepIdx - 1);
          leaving.current = true;
          saveDraft(draftKey, null);
          router.push("/customer");
        }}
      />

      {bookingOff && (
        <div className="mb-4">
          <Notice>
            <span className="flex items-start gap-1.5">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                <b>{BEING_SET_UP}.</b> You can look at prices, but booking isn&apos;t open yet.
              </span>
            </span>
          </Notice>
        </div>
      )}

      {assist && stepIdx === 0 && (
        <div className="mb-4">
          <Notice>
            <span className="flex items-start gap-1.5">
              <Bot className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                <b>Your AI assistant filled this in.</b> Check each detail and add your address. Nothing is booked until you pay
                the deposit yourself.
              </span>
            </span>
          </Notice>
        </div>
      )}

      {notice && stepIdx === 0 && (
        <div className="mb-4">
          <Notice>
            <span className="flex items-start gap-1.5">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {notice}
            </span>
          </Notice>
        </div>
      )}

      {step === "home" && (
        <HomeProfileStep
          bookingType={bookingType}
          availableTypes={available}
          onBookingType={chooseType}
          typeBlurb={typeBlurb}
          home={home}
          onHome={(patch) => {
            // A suggestion picked without a signature means the server isn't signing locations yet.
            if ("location_token" in patch && patch.lat != null) setSigningOff(needsToken && !patch.location_token);
            setHome((h) => ({ ...h, ...patch }));
          }}
          tier={tier}
          onTier={setTier}
          entryNotes={entryNotes}
          onEntryNotes={setEntryNotes}
          outOfArea={outOfArea}
          // When the server isn't signing addresses, picking again can't help: don't ask for it.
          needsToken={needsToken && !signingOff}
        />
      )}
      {step === "plan" && <PlanStep plans={plans} error={plansError} plan={plan} onPlan={setPlan} />}
      {step === "rooms" && (
        <RoomScopeStep
          rooms={rooms}
          onRooms={setRooms}
          layoutNotes={layoutNotes}
          onLayoutNotes={setLayoutNotes}
          prefilledFromBaseline={prefilled}
          seededFrom={seeded && !prefilled ? { bedrooms: home.bedrooms, bathrooms: home.bathrooms } : null}
        />
      )}
      {step === "time" && (
        <>
          <TimeEstimateStep
            days={days}
            day={day}
            onDay={onDay}
            win={win}
            onWin={setWin}
            quote={quote}
            loading={quoteLoading}
            error={quoteError}
            bookingType={bookingType}
            roomCount={rooms.length}
            // Plan and credit cleans are priced from the baseline home, so only show the size typed here when it is used.
            home={bookingType === "baseline_deep" || bookingType === "one_time" ? { sqft: home.sqft, bedrooms: home.bedrooms, bathrooms: home.bathrooms } : undefined}
          />
          <div className="mt-3">
            <ErrorNote>{error}</ErrorNote>
            {quoteError && <Button variant="secondary" onClick={refreshQuote}>Retry estimate</Button>}
          </div>
        </>
      )}

      <ActionBarSpacer />
      <ActionBar hint={hint}>
        {step !== "time" ? (
          <Button size="lg" full disabled={!ok[step]} onClick={() => go(stepIdx + 1)}>
            Continue <ArrowRight className="h-4 w-4" />
          </Button>
        ) : (
          <Button size="lg" full disabled={!ok.home || !ok.rooms || !ok.time || bookingOff} onClick={() => setCheckoutOpen(true)}>
            {dueToday > 0 ? `Continue · ${money(dueToday)} due today` : "Continue to confirm"}
          </Button>
        )}
      </ActionBar>

      {/* Real payments. Stays mounted while a changed quote reloads, so the sheet can show the new price. */}
      {payMode === "stripe" && (step === "time" || checkoutOpen) && (
        <LazyStripeCheckout
          open={checkoutOpen}
          onClose={closeCheckout}
          lines={quote ? checkoutLines : null}
          total={quote?.deposit ?? 0}
          ensureRequest={ensureRequest}
          buildBooking={buildBooking}
          getLocationToken={getLocationToken}
          returnUrl={typeof window === "undefined" ? "" : `${window.location.origin}${pathname}${ownParams ? `?${ownParams}` : ""}`}
          onBooked={stripeBooked}
          onDone={stripeDone}
          onQuoteChanged={() => {
            dropRequest();
            refreshQuote();
          }}
          onNewRequest={dropRequest}
          onChangeAddress={changeAddress}
          onEarlierBooking={(id) => void earlier(id)}
        />
      )}

      {payMode === "simulated" && quote && (
        <SimulatedCheckout
          open={checkoutOpen}
          onClose={closeCheckout}
          lines={checkoutLines}
          total={quote.deposit}
          confirmLabel={quote.deposit > 0 ? `Pay deposit ${money(quote.deposit)}` : "Confirm clean"}
          onConfirm={confirmBooking}
        />
      )}
    </div>
  );
}
