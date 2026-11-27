"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import clsx from "clsx";
import { ArrowLeft, ArrowRight, ChevronRight, Gift, Info, Repeat, ShieldCheck, Sparkles } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card, ErrorNote } from "@/components/ui";
import { SimulatedCheckout } from "@/components/checkout/SimulatedCheckout";
import { supabase } from "@/lib/supabase";
import { demoGeocode } from "@/lib/geo";
import { errMsg } from "@/lib/format";
import { CREDITS_FOR_FREE_DEEP } from "@/lib/pricing";
import { num, type BookingType, type RoomDraft, type ServiceTier } from "@/lib/types";
import { ActionBar, ActionBarSpacer } from "./ActionBar";
import { StepIndicator } from "./StepIndicator";
import { LocationTierStep } from "./LocationTierStep";
import { RoomScopeStep, newRoom, type RoomForm } from "./RoomScopeStep";
import {
  TIME_WINDOWS,
  TimeEstimateStep,
  nextSevenDays,
  windowAvailable,
  windowISO,
  type WindowKey,
} from "./TimeEstimateStep";
import { buildQuote } from "./lines";

const BOOKING_TYPES: BookingType[] = ["pay_per_clean", "subscription_deep_baseline", "subscription_maintenance"];
const TIERS: ServiceTier[] = ["standard", "deep", "move_out"];

function firstOpenWindow(day: Date): WindowKey | null {
  return TIME_WINDOWS.find((w) => windowAvailable(day, w))?.key ?? null;
}

export function BookWizard() {
  const { profile, refreshProfile } = useAuth();
  const router = useRouter();
  const params = useSearchParams();

  const credits = num(profile?.clean_credits);
  const subActive = profile?.subscription_status === "active" && !!profile?.baseline_job_id;

  // ---- initial state from search params (profile is loaded — AppShell gates children) ----
  const [notice, setNotice] = useState<string | null>(null);
  const [bookingType, setBookingType] = useState<BookingType | null>(() => {
    const t = params.get("type") as BookingType | null;
    if (!t || !BOOKING_TYPES.includes(t)) return null;
    if (t === "subscription_maintenance" && !subActive) return "subscription_deep_baseline";
    return t;
  });
  const [step, setStep] = useState(() => (bookingType ? 1 : 0));
  const [chosenTier, setChosenTier] = useState<ServiceTier>(() => {
    const t = params.get("tier") as ServiceTier | null;
    return t && TIERS.includes(t) ? t : "standard";
  });
  const [redeem, setRedeem] = useState(
    () => params.get("redeem") === "1" && bookingType === "pay_per_clean" && credits >= CREDITS_FOR_FREE_DEEP,
  );
  const [address, setAddress] = useState(profile?.address ?? "");
  const [rooms, setRooms] = useState<RoomForm[]>([]);
  const [layoutNotes, setLayoutNotes] = useState("");
  const [prefilled, setPrefilled] = useState(false);
  const days = useMemo(() => nextSevenDays(), []);
  const [day, setDay] = useState<Date | null>(() => days.find((d) => firstOpenWindow(d)) ?? null);
  const [win, setWin] = useState<WindowKey | null>(() => (day ? firstOpenWindow(day) : null));
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bookedId = useRef<string | null>(null);

  // Explain any param coercion once.
  const noticeShown = useRef(false);
  useEffect(() => {
    if (noticeShown.current) return;
    noticeShown.current = true;
    if (params.get("type") === "subscription_maintenance" && !subActive)
      setNotice("Maintenance cleans unlock after your baseline Deep Clean — let's book that first.");
    else if (params.get("redeem") === "1" && credits < CREDITS_FOR_FREE_DEEP)
      setNotice(`You need ${CREDITS_FOR_FREE_DEEP} Clean Credits to redeem a free Deep Clean (you have ${credits}).`);
  }, [params, subActive, credits]);

  // Maintenance convenience: prefill room names from the baseline job.
  const baselineId = profile?.baseline_job_id;
  useEffect(() => {
    if (bookingType !== "subscription_maintenance" || !baselineId || prefilled) return;
    let cancelled = false;
    supabase()
      .from("job_rooms")
      .select("room_name, sort_order")
      .eq("job_id", baselineId)
      .order("sort_order")
      .then(({ data }) => {
        if (cancelled || !data?.length) return;
        setPrefilled(true);
        setRooms((prev) => {
          if (prev.length) return prev;
          const out: RoomForm[] = [];
          for (const r of data as { room_name: string }[]) out.push(newRoom(r.room_name, out.map((o) => o.room_name)));
          return out;
        });
      });
    return () => {
      cancelled = true;
    };
  }, [bookingType, baselineId, prefilled]);

  const quote = useMemo(
    () => buildQuote(bookingType ?? "pay_per_clean", chosenTier, rooms.length, redeem),
    [bookingType, chosenTier, rooms.length, redeem],
  );

  // ---- validation ----
  const missingPhotos = rooms.filter((r) => !r.customer_photo_url).length;
  const unnamed = rooms.some((r) => !r.room_name.trim());
  const step1Ok = address.trim().length >= 5;
  const step2Ok = rooms.length > 0 && missingPhotos === 0 && !unnamed;
  const step3Ok = !!day && !!win && windowAvailable(day, TIME_WINDOWS.find((w) => w.key === win)!);

  const hint =
    step === 1 && !step1Ok
      ? "Enter the address to clean"
      : step === 2 && rooms.length === 0
        ? "Add at least one room"
        : step === 2 && missingPhotos > 0
          ? `Add a photo for every room (${missingPhotos} missing)`
          : step === 2 && unnamed
            ? "Give every room a name"
            : step === 3 && !step3Ok
              ? "Pick a day and arrival window"
              : null;

  const go = (n: number) => {
    setError(null);
    setStep(n);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const choosePlan = (t: BookingType) => {
    setBookingType(t);
    if (t !== "pay_per_clean") setRedeem(false);
    if (t !== "subscription_maintenance" && prefilled) {
      // Drop untouched baseline prefills when switching away from maintenance.
      setRooms((prev) => prev.filter((r) => r.customer_photo_url || r.customer_note));
      setPrefilled(false);
    }
    go(1);
  };

  const onDay = (d: Date) => {
    setDay(d);
    const current = TIME_WINDOWS.find((w) => w.key === win);
    if (!current || !windowAvailable(d, current)) setWin(firstOpenWindow(d));
  };

  const confirmBooking = async (cardLast4: string) => {
    if (!bookingType || !day || !win) throw new Error("Pick a time first");
    setError(null);
    const addr = address.trim();
    const coords: [number, number] =
      profile?.address && profile.address.trim() === addr && profile.lat != null && profile.lng != null
        ? [num(profile.lat), num(profile.lng)]
        : demoGeocode(addr);
    const { start, end } = windowISO(day, win);
    const payload: RoomDraft[] = rooms.map((r) => ({
      room_name: r.room_name.trim(),
      customer_note: r.customer_note.trim(),
      customer_photo_url: r.customer_photo_url,
    }));
    const { data, error: rpcError } = await supabase().rpc("book_job", {
      p_booking_type: bookingType,
      p_service_tier: quote.tier,
      p_address: addr,
      p_lat: coords[0],
      p_lng: coords[1],
      p_scheduled_window: start,
      p_scheduled_end: end,
      p_layout_notes: layoutNotes.trim() || null,
      p_rooms: payload,
      p_redeem_credits: redeem,
      p_card_last4: cardLast4,
    });
    if (rpcError || !data) {
      const msg = errMsg(rpcError ?? "Booking failed");
      setError(msg);
      throw new Error(msg);
    }
    bookedId.current = String(data);
    await refreshProfile();
    // Let the "authorized" animation play, then jump to the live tracker.
    setTimeout(() => {
      if (bookedId.current) router.replace(`/customer/jobs/${bookedId.current}`);
    }, 1100);
  };

  const closeCheckout = () => {
    if (bookedId.current) router.replace(`/customer/jobs/${bookedId.current}`);
    else setCheckoutOpen(false);
  };

  // ---- Step 0: choose a plan ----
  if (step === 0 || !bookingType) {
    return (
      <div className="space-y-3">
        <div className="px-1 pt-1">
          <h1 className="text-2xl font-extrabold tracking-tight">Book a clean</h1>
          <p className="text-sm text-ink-2">How would you like to book?</p>
        </div>
        {notice && <Notice>{notice}</Notice>}
        <PlanCard
          onClick={() => choosePlan("pay_per_clean")}
          icon={<Gift className="h-5 w-5" />}
          tag="Option A"
          title="Pay-Per-Clean"
          body="Any tier, whenever you need it. Earns +1 Clean Credit on completion — 5 credits = a free Deep Clean."
          badge={`${Math.min(credits, CREDITS_FOR_FREE_DEEP)}/${CREDITS_FOR_FREE_DEEP} credits`}
        />
        {subActive ? (
          <PlanCard
            onClick={() => choosePlan("subscription_maintenance")}
            icon={<Repeat className="h-5 w-5" />}
            tag="Option B · Subscription"
            title="Maintenance clean"
            body="Your Baseline is locked. Standard tier at 20% off, with today's photos compared against your Baseline."
            badge="20% off"
          />
        ) : (
          <PlanCard
            onClick={() => choosePlan("subscription_deep_baseline")}
            icon={<ShieldCheck className="h-5 w-5" />}
            tag="Option B · Subscription"
            title="Start with a Baseline Deep Clean"
            body="One Deep Clean sets your home's visual Baseline, then unlocks recurring maintenance cleans at 20% off."
            badge="Step 1 of plan"
          />
        )}
      </div>
    );
  }

  return (
    <div>
      <StepIndicator current={step} />
      {notice && step === 1 && (
        <div className="mb-3">
          <Notice>{notice}</Notice>
        </div>
      )}

      {step === 1 && (
        <>
          <PlanSummary bookingType={bookingType} redeem={redeem} onChange={() => go(0)} />
          <LocationTierStep
            bookingType={bookingType}
            address={address}
            onAddress={setAddress}
            tier={quote.tier}
            onTier={setChosenTier}
            redeem={redeem}
            onRedeem={setRedeem}
            credits={credits}
          />
        </>
      )}
      {step === 2 && (
        <RoomScopeStep
          rooms={rooms}
          onRooms={setRooms}
          layoutNotes={layoutNotes}
          onLayoutNotes={setLayoutNotes}
          prefilledFromBaseline={prefilled && bookingType === "subscription_maintenance"}
        />
      )}
      {step === 3 && (
        <>
          <TimeEstimateStep
            days={days}
            day={day}
            onDay={onDay}
            win={win}
            onWin={setWin}
            quote={quote}
            bookingType={bookingType}
            roomCount={rooms.length}
          />
          <div className="mt-3">
            <ErrorNote>{error}</ErrorNote>
          </div>
        </>
      )}

      <ActionBarSpacer />
      <ActionBar hint={hint}>
        <Button variant="secondary" size="lg" className="w-28 shrink-0" onClick={() => go(step - 1)}>
          <ArrowLeft className="h-4 w-4" /> Back
        </Button>
        {step < 3 ? (
          <Button size="lg" className="flex-1" disabled={step === 1 ? !step1Ok : !step2Ok} onClick={() => go(step + 1)}>
            Continue <ArrowRight className="h-4 w-4" />
          </Button>
        ) : (
          <Button size="lg" className="flex-1" disabled={!step3Ok} onClick={() => setCheckoutOpen(true)}>
            Continue to checkout
          </Button>
        )}
      </ActionBar>

      <SimulatedCheckout
        open={checkoutOpen}
        onClose={closeCheckout}
        lines={quote.lines}
        total={quote.price}
        onConfirm={confirmBooking}
      />
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 rounded-xl bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {children}
    </p>
  );
}

function PlanCard({
  onClick,
  icon,
  tag,
  title,
  body,
  badge,
}: {
  onClick: () => void;
  icon: React.ReactNode;
  tag: string;
  title: string;
  body: string;
  badge: string;
}) {
  return (
    <button type="button" onClick={onClick} className="block w-full text-left">
      <Card className="flex items-center gap-3 p-4 transition active:scale-[0.99]">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-ink-3">{tag}</span>
            <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-bold text-ink-2">{badge}</span>
          </span>
          <span className="mt-1 block text-lg font-extrabold">{title}</span>
          <span className="block text-sm text-ink-2">{body}</span>
        </span>
        <ChevronRight className="h-5 w-5 shrink-0 text-ink-3" />
      </Card>
    </button>
  );
}

function PlanSummary({ bookingType, redeem, onChange }: { bookingType: BookingType; redeem: boolean; onChange: () => void }) {
  const label =
    bookingType === "pay_per_clean"
      ? redeem
        ? "Pay-Per-Clean · free with credits"
        : "Pay-Per-Clean · earns +1 credit"
      : bookingType === "subscription_deep_baseline"
        ? "Subscription · Baseline Deep Clean"
        : "Subscription · Maintenance (20% off)";
  return (
    <div
      className={clsx(
        "mb-4 flex items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5",
        bookingType === "pay_per_clean" ? "bg-surface-2" : "bg-brand-soft",
      )}
    >
      <span className="flex items-center gap-2 text-sm font-semibold">
        <Sparkles className="h-4 w-4 text-brand" /> {label}
      </span>
      <button type="button" onClick={onChange} className="text-sm font-semibold text-brand">
        Change
      </button>
    </div>
  );
}
