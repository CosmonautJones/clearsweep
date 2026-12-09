"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { OwnerTwoStepSettings } from "@/components/auth/OwnerTwoStep";
import { usePathname, useRouter } from "next/navigation";
import { CheckCircle2, CreditCard, HelpCircle, Home, KeyRound, LogOut, MapPin, Receipt, UserRound } from "lucide-react";
import { AddressInput } from "@/components/AddressInput";
import { useAuth } from "@/components/providers/AuthProvider";
import { TextField } from "@/components/auth/AuthUI";
import { ThemePicker } from "@/components/ThemePicker";
import { NotificationSettings } from "@/components/notifications/NotificationSettings";
import { disablePushQuietly } from "@/components/notifications/pushClient";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { supabase } from "@/lib/supabase";
import { formatPhone, initialsOf, nameError, normalizePhone, phoneError, rpcErrorMessage } from "@/lib/authLogic";
import { errMsg } from "@/lib/format";
import { APP_VERSION } from "@/lib/version";
import { LazyCardSheet } from "@/components/checkout/lazy";
import { removeCard, saveCard } from "@/lib/payments/client";
import { CARD_NOT_SAVED, cardOutcome, setupReturn } from "@/lib/payments/cardFlow";
import { STRIPE_RETURN_PARAMS } from "@/lib/payments/checkoutMachine";
import { cardLabel } from "@/lib/payments/receipt";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";
import type { Role } from "@/lib/types";

const ROLE_LABEL: Record<Role, string> = { customer: "Customer", crew: "BrightClean crew", owner: "Owner" };

/** Live-mode header button + sheet: who's signed in, edit name / phone, notifications, theme, sign out. */
export function AccountMenu() {
  const { session, profile, signOut, refreshProfile } = useAuth();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cardOpen, setCardOpen] = useState(false);
  // "Remove card": asked twice (button, then confirm); the server decides whether it may go.
  const [removeAsk, setRemoveAsk] = useState(false);
  const [removing, setRemoving] = useState(false);
  const payMode = usePaymentsMode();
  // Absent before the payments migration, and for anyone who has never paid by card.
  const card = cardLabel(profile?.card_brand, profile?.card_last4);
  const canAddCard = payMode === "stripe" && profile?.role === "customer";

  // Back from a bank page after "Update card" (redirect-based confirmation): say how it ended.
  const pathname = usePathname();
  const [cardNotice, setCardNotice] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    // The booking wizard reads its own return parameters.
    if (pathname.startsWith("/customer/book")) return;
    const back = setupReturn(window.location.search);
    if (!back) return;
    const url = new URL(window.location.href);
    for (const k of STRIPE_RETURN_PARAMS) url.searchParams.delete(k);
    window.history.replaceState(window.history.state, "", url);
    let alive = true;
    const show = (ok: boolean, text: string) => {
      if (!alive) return;
      setCardNotice({ ok, text });
      setOpen(true);
    };
    if (back.failed) return show(false, `Your bank didn't approve that card. ${CARD_NOT_SAVED}`);
    void saveCard(back.intentId).then((answer) => {
      const o = cardOutcome(answer);
      if (o.state === "failed") return show(false, o.message);
      void refreshProfile();
      show(true, o.state === "saved" ? "Your new card is saved." : "Your bank is still confirming your new card. It will show here once that's done.");
    });
    return () => {
      alive = false;
    };
    // Once per page load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const storedName = profile?.full_name ?? "";
  const storedPhone = profile?.phone ?? "";
  const wasOpen = useRef(false);

  // Customer home defaults & Crew base/availability state.
  const [entryDefault, setEntryDefault] = useState("");
  const [layoutDefault, setLayoutDefault] = useState("");
  const [savingHome, setSavingHome] = useState(false);
  const [savedHome, setSavedHome] = useState(false);

  const [crewAddr, setCrewAddr] = useState("");
  const [crewLat, setCrewLat] = useState<number | null>(null);
  const [crewLng, setCrewLng] = useState<number | null>(null);
  const [crewRad, setCrewRad] = useState(25);
  const [crewDays, setCrewDays] = useState<Record<string, boolean>>({
    mon: true, tue: true, wed: true, thu: true, fri: true, sat: true, sun: false,
  });
  const [savingCrew, setSavingCrew] = useState(false);
  const [savedCrew, setSavedCrew] = useState(false);

  // Reset the form ONLY when the sheet transitions closed → open (never clobber typing on realtime updates).
  useEffect(() => {
    if (open && !wasOpen.current) {
      setFullName(storedName);
      setPhone(formatPhone(storedPhone));
      setEntryDefault(profile?.default_entry_notes ?? "");
      setLayoutDefault(profile?.default_layout_notes ?? "");
      setCrewAddr(profile?.address ?? "");
      setCrewLat(profile?.lat ?? null);
      setCrewLng(profile?.lng ?? null);
      setCrewRad(profile?.crew_radius_miles ?? 25);
      setCrewDays(
        profile?.crew_availability ?? {
          mon: true, tue: true, wed: true, thu: true, fri: true, sat: true, sun: false,
        },
      );
      setTouched(false);
      setSaved(false);
      setSavedHome(false);
      setSavedCrew(false);
      setError(null);
      setRemoveAsk(false);
    }
    wasOpen.current = open;
  }, [open, storedName, storedPhone, profile]);

  const email = session?.user.email ?? "";
  const initials = initialsOf(storedName);
  const nameErr = nameError(fullName);
  const phoneErr = phoneError(phone);
  const nextPhone = normalizePhone(phone);
  const dirty = fullName.trim() !== storedName || (nextPhone ?? phone) !== storedPhone;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setSaved(false);
    setError(null);
    if (!profile || nameErr || phoneErr) return;
    setSaving(true);
    try {
      const { error: e2 } = await supabase()
        .from("profiles")
        .update({ full_name: fullName.trim(), phone: nextPhone || null })
        .eq("id", profile.id);
      if (e2) throw e2;
      await refreshProfile();
      setSaved(true);
    } catch (err) {
      setError(rpcErrorMessage(err, "We couldn't save your details. Please try again."));
    } finally {
      setSaving(false);
    }
  };

  const saveHomeDefaults = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingHome(true);
    setSavedHome(false);
    setError(null);
    try {
      const { error: e2 } = await supabase().rpc("save_customer_home_defaults", {
        p_entry_notes: entryDefault.trim() || null,
        p_layout_notes: layoutDefault.trim() || null,
      });
      if (e2) throw e2;
      await refreshProfile();
      setSavedHome(true);
    } catch (err) {
      setError(rpcErrorMessage(err, "We couldn't save your home defaults. Please try again."));
    } finally {
      setSavingHome(false);
    }
  };

  const saveCrewPrefs = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingCrew(true);
    setSavedCrew(false);
    setError(null);
    try {
      const { error: e2 } = await supabase().rpc("save_crew_profile", {
        p_address: crewAddr.trim() || null,
        p_lat: crewLat,
        p_lng: crewLng,
        p_radius_miles: crewRad,
        p_availability: crewDays,
      });
      if (e2) throw e2;
      await refreshProfile();
      setSavedCrew(true);
    } catch (err) {
      setError(rpcErrorMessage(err, "We couldn't save your crew settings. Please try again."));
    } finally {
      setSavingCrew(false);
    }
  };

  const doRemoveCard = async () => {
    if (removing) return;
    setRemoving(true);
    const result = await removeCard();
    setRemoving(false);
    setRemoveAsk(false);
    // A refusal carries the reason in the server's own words (a clean booked, a plan to pause…).
    if (result.kind === "error") return setCardNotice({ ok: false, text: result.message });
    await refreshProfile();
    setCardNotice({ ok: true, text: "Your card was removed." });
  };

  const doSignOut = async () => {
    setSigningOut(true);
    setError(null);
    try {
      // Alerts for this account must stop on a device that has signed out.
      await disablePushQuietly();
      await signOut();
      setOpen(false);
      router.replace("/login");
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex h-10 w-10 items-center justify-center rounded-full bg-surface-2 text-xs font-extrabold text-ink-2 hover:bg-line"
        aria-label="Account menu"
        aria-haspopup="dialog"
        title="Account"
      >
        {initials || <UserRound className="h-5 w-5" />}
      </button>

      <Sheet open={open} onClose={() => setOpen(false)} title="Account">
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand text-base font-extrabold text-white">
              {initials || <UserRound className="h-6 w-6" />}
            </span>
            <div className="min-w-0">
              <p className="truncate text-base font-extrabold">{storedName || "Your account"}</p>
              <p className="truncate text-sm text-ink-2">{email}</p>
              {profile && <p className="text-xs font-semibold text-ink-3">{ROLE_LABEL[profile.role]}</p>}
            </div>
          </div>

          <form onSubmit={save} noValidate className="space-y-3 rounded-2xl border border-line p-4">
            <p className="font-bold">Your details</p>
            <TextField
              label="Full name"
              name="name"
              autoComplete="name"
              autoCapitalize="words"
              value={fullName}
              onChange={(v) => {
                setFullName(v);
                setSaved(false);
              }}
              error={touched ? nameErr : null}
              disabled={saving}
            />
            <TextField
              label="Mobile number"
              name="tel"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="(734) 555-0123"
              value={phone}
              onChange={(v) => {
                setPhone(v);
                setSaved(false);
              }}
              error={touched ? phoneErr : null}
              disabled={saving}
            />
            {saved && !dirty && (
              <p role="status" className="flex items-center gap-1.5 text-sm font-semibold text-emerald-700">
                <CheckCircle2 className="h-4 w-4" /> Saved
              </p>
            )}
            <Button type="submit" full loading={saving} disabled={!dirty}>
              Save changes
            </Button>
          </form>

          {(card || canAddCard || cardNotice) && (
            <section aria-label="Card on file" className="space-y-3 rounded-2xl border border-line p-4">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 text-ink-2">
                  <CreditCard className="h-5 w-5" />
                </span>
                <div className="min-w-0">
                  <p className="font-bold">{card ? `Card on file: ${card}` : "No card on file"}</p>
                  <p className="text-xs text-ink-3">
                    {card ? "Used for your balance and scheduled plan visits." : "Add one so your balance and plan visits can be charged."}
                  </p>
                </div>
              </div>
              {cardNotice &&
                (cardNotice.ok ? (
                  <p role="status" className="flex items-start gap-1.5 text-sm font-semibold text-emerald-700">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> {cardNotice.text}
                  </p>
                ) : (
                  <ErrorNote>{cardNotice.text}</ErrorNote>
                ))}
              {payMode === "stripe" && (
                <Button
                  variant="secondary"
                  full
                  onClick={() => {
                    // The card form can't sit above this (modal) sheet: Stripe's bank check opens on the page itself.
                    setOpen(false);
                    setCardNotice(null);
                    setCardOpen(true);
                  }}
                >
                  {card ? "Update card" : "Add a card"}
                </Button>
              )}
              {payMode === "stripe" &&
                card &&
                (removeAsk ? (
                  <div role="group" aria-label="Remove card" className="space-y-2 rounded-xl bg-surface-2 p-3">
                    <p className="text-sm text-ink-2">
                      Remove {card}? It won&apos;t be charged again. You&apos;ll enter a card the next time you book.
                    </p>
                    <div className="flex gap-2">
                      <Button variant="secondary" className="min-w-0 flex-1" disabled={removing} onClick={() => setRemoveAsk(false)}>
                        Keep card
                      </Button>
                      <Button variant="danger" className="min-w-0 flex-1" loading={removing} onClick={doRemoveCard}>
                        Remove card
                      </Button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="flex min-h-11 w-full items-center justify-center rounded-full text-[15px] font-semibold text-red-700 hover:bg-surface-2"
                    onClick={() => {
                      setCardNotice(null);
                      setRemoveAsk(true);
                    }}
                  >
                    Remove card
                  </button>
                ))}
            </section>
          )}

          {profile?.role === "customer" && (
            <>
              <form onSubmit={saveHomeDefaults} className="space-y-3 rounded-2xl border border-line p-4">
                <p className="flex items-center gap-2 font-bold">
                  <Home className="h-4 w-4 text-brand" /> Saved home notes
                </p>
                <p className="text-xs text-ink-3">
                  Pre-filled on your future bookings so you don&apos;t have to retype door codes or pet notes.
                </p>
                <label className="block">
                  <span className="text-xs font-semibold text-ink-2">Default entry instructions</span>
                  <textarea
                    rows={2}
                    maxLength={1000}
                    value={entryDefault}
                    onChange={(e) => { setEntryDefault(e.target.value); setSavedHome(false); }}
                    placeholder="Gate code, lockbox, where to park…"
                    className="mt-1 w-full rounded-xl border border-line bg-surface-2 p-2.5 text-sm"
                  />
                </label>
                <label className="block">
                  <span className="text-xs font-semibold text-ink-2">Default home &amp; pet notes</span>
                  <textarea
                    rows={2}
                    maxLength={2000}
                    value={layoutDefault}
                    onChange={(e) => { setLayoutDefault(e.target.value); setSavedHome(false); }}
                    placeholder="Friendly dog, shoes off, delicate marble counters…"
                    className="mt-1 w-full rounded-xl border border-line bg-surface-2 p-2.5 text-sm"
                  />
                </label>
                {savedHome && (
                  <p role="status" className="flex items-center gap-1.5 text-sm font-semibold text-emerald-700">
                    <CheckCircle2 className="h-4 w-4" /> Saved
                  </p>
                )}
                <Button type="submit" variant="secondary" full loading={savingHome}>
                  Save home notes
                </Button>
              </form>

              <Link
                href="/customer/billing"
                onClick={() => setOpen(false)}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-full border border-line bg-card text-[15px] font-semibold text-ink hover:bg-surface-2"
              >
                <Receipt className="h-4 w-4 text-brand" /> Billing &amp; receipts
              </Link>
            </>
          )}

          {profile?.role === "crew" && (
            <form onSubmit={saveCrewPrefs} className="space-y-3 rounded-2xl border border-line p-4">
              <p className="flex items-center gap-2 font-bold">
                <MapPin className="h-4 w-4 text-brand" /> Home base &amp; availability
              </p>
              <AddressInput
                label="Starting address (for radar distance)"
                value={crewAddr}
                resolved={crewLat != null && crewLng != null}
                onChange={(v, place) => {
                  setCrewAddr(v);
                  if (place) {
                    setCrewLat(place.lat);
                    setCrewLng(place.lng);
                  } else {
                    setCrewLat(null);
                    setCrewLng(null);
                  }
                  setSavedCrew(false);
                }}
              />
              <div>
                <span className="text-xs font-semibold text-ink-2">Default radar radius</span>
                <div className="mt-1.5 flex gap-2">
                  {[10, 25, 50].map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => { setCrewRad(r); setSavedCrew(false); }}
                      className={`h-10 flex-1 rounded-xl border text-xs font-bold ${crewRad === r ? "border-brand bg-brand-soft text-brand" : "border-line bg-surface-2 text-ink-2"}`}
                    >
                      {r} mi
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <span className="text-xs font-semibold text-ink-2">Usual working days</span>
                <div className="mt-1.5 grid grid-cols-7 gap-1">
                  {(["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((d) => {
                    const on = !!crewDays[d];
                    return (
                      <button
                        key={d}
                        type="button"
                        aria-pressed={on}
                        onClick={() => { setCrewDays((prev) => ({ ...prev, [d]: !prev[d] })); setSavedCrew(false); }}
                        className={`h-10 rounded-lg text-[11px] font-bold uppercase ${on ? "bg-brand text-white" : "bg-surface-2 text-ink-3"}`}
                      >
                        {d.slice(0, 2)}
                      </button>
                    );
                  })}
                </div>
              </div>
              {savedCrew && (
                <p role="status" className="flex items-center gap-1.5 text-sm font-semibold text-emerald-700">
                  <CheckCircle2 className="h-4 w-4" /> Saved
                </p>
              )}
              <Button type="submit" variant="secondary" full loading={savingCrew}>
                Save work settings
              </Button>
            </form>
          )}

          <NotificationSettings />

          {profile?.role === "owner" && <OwnerTwoStepSettings />}

          <ThemePicker roomy hint="Saved on this device." />

          <ErrorNote>{error}</ErrorNote>

          <Link
            href="/reset-password"
            onClick={() => setOpen(false)}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-full bg-surface-2 text-[15px] font-semibold text-ink hover:bg-line"
          >
            <KeyRound className="h-4 w-4" /> Change password
          </Link>
          <Button variant="secondary" full loading={signingOut} onClick={doSignOut}>
            <LogOut className="h-4 w-4" /> Sign out
          </Button>

          <div className="flex items-center justify-center gap-4 pt-1 text-xs text-ink-3">
            <Link href="/help" onClick={() => setOpen(false)} className="inline-flex items-center gap-1 hover:text-ink">
              <HelpCircle className="h-3.5 w-3.5" /> Help
            </Link>
            <Link href="/terms" onClick={() => setOpen(false)} className="hover:text-ink">Terms</Link>
            <Link href="/privacy" onClick={() => setOpen(false)} className="hover:text-ink">Privacy</Link>
          </div>
          <p className="pb-1 text-center text-xs text-ink-3">ScrubSite v{APP_VERSION}</p>
        </div>
      </Sheet>
      {payMode === "stripe" && cardOpen && (
        <LazyCardSheet open={cardOpen} onClose={() => setCardOpen(false)} current={card} onSaved={() => void refreshProfile()} />
      )}
    </>
  );
}
