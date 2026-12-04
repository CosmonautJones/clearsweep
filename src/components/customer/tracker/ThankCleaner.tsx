"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { ExternalLink, HandCoins, Star } from "lucide-react";
import { Button, Card, ErrorNote } from "@/components/ui";
import { supabase } from "@/lib/supabase";
import { errMsg, money } from "@/lib/format";
import { canRate, canTip, firstName, maxTip, parseTip, tipPresets } from "@/lib/thanks";
import type { Job } from "@/lib/types";

interface Review {
  rating: number;
  comment: string | null;
  created_at: string;
}

/**
 * After an approved clean (0.8): rate it, and tip the cleaner. A rating of any score offers the
 * owner's Google review link when one is set (Google does not allow asking only happy customers).
 * Tips go entirely to the cleaner and are charged to the card on file (or recorded in demo mode).
 */
export function ThankCleaner({ job, crewName, onTipped }: { job: Job; crewName: string | null; onTipped: () => void }) {
  const name = firstName(crewName);
  const [review, setReview] = useState<Review | null | undefined>(undefined);
  const [reviewLink, setReviewLink] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    supabase()
      .from("job_reviews")
      .select("rating, comment, created_at")
      .eq("job_id", job.id)
      .maybeSingle()
      // A database without ratings (before migration 22) just shows no rating card.
      .then(({ data, error }) => alive && setReview(error ? null : ((data as Review | null) ?? null)));
    supabase()
      .from("rate_card")
      .select("review_link")
      .eq("id", 1)
      .maybeSingle()
      .then(({ data }) => alive && setReviewLink((data as { review_link?: string | null } | null)?.review_link ?? null));
    return () => {
      alive = false;
    };
  }, [job.id]);

  const tipOpen = canTip(job);
  const rateOpen = review !== undefined && canRate(job, review?.created_at ?? null);
  const tipped = Number(job.tip_amount ?? 0);
  if (!tipOpen && !rateOpen && !review && tipped <= 0) return null;

  return (
    <Card className="space-y-4 p-4">
      {(rateOpen || review) && (
        <RateBlock
          job={job}
          name={name}
          review={review ?? null}
          open={rateOpen}
          reviewLink={reviewLink}
          onRated={(r, link) => {
            setReview(r);
            if (link) setReviewLink(link);
          }}
        />
      )}
      {tipOpen ? (
        <TipBlock job={job} name={name} onTipped={onTipped} />
      ) : tipped > 0 ? (
        <p className="flex items-center gap-2 text-sm font-semibold text-emerald-700">
          <HandCoins className="h-4 w-4" aria-hidden /> You tipped {name} {money(tipped)}. Thank you!
        </p>
      ) : null}
    </Card>
  );
}

function Stars({ value, onPick, disabled }: { value: number; onPick?: (n: number) => void; disabled?: boolean }) {
  return (
    <div className="flex gap-1" role={onPick ? "radiogroup" : undefined} aria-label="Rating">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          role={onPick ? "radio" : undefined}
          aria-checked={onPick ? value === n : undefined}
          aria-label={`${n} star${n === 1 ? "" : "s"}`}
          disabled={disabled || !onPick}
          onClick={() => onPick?.(n)}
          className="rounded-full p-1 disabled:cursor-default"
        >
          <Star className={clsx("h-8 w-8", n <= value ? "fill-amber-400 text-amber-400" : "text-line")} />
        </button>
      ))}
    </div>
  );
}

function RateBlock({
  job,
  name,
  review,
  open,
  reviewLink,
  onRated,
}: {
  job: Job;
  name: string;
  review: Review | null;
  open: boolean;
  reviewLink: string | null;
  onRated: (r: Review, link: string | null) => void;
}) {
  const [stars, setStars] = useState(review?.rating ?? 0);
  const [comment, setComment] = useState(review?.comment ?? "");
  const [editing, setEditing] = useState(!review);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (review && !editing) {
      setStars(review.rating);
      setComment(review.comment ?? "");
    }
  }, [review, editing]);

  async function save() {
    setSaving(true);
    setError(null);
    const { data, error: e } = await supabase().rpc("rate_job", { p_job_id: job.id, p_rating: stars, p_comment: comment.trim() || null });
    setSaving(false);
    if (e) return setError(errMsg(e));
    const link = (data as { review_link?: string | null } | null)?.review_link ?? null;
    onRated({ rating: stars, comment: comment.trim() || null, created_at: review?.created_at ?? new Date().toISOString() }, link);
    setEditing(false);
  }

  if (review && !editing)
    return (
      <div className="space-y-2">
        <p className="font-extrabold">Your rating</p>
        <Stars value={review.rating} />
        {review.comment && <p className="text-sm text-ink-2">&ldquo;{review.comment}&rdquo;</p>}
        {reviewLink && (
          <a href={reviewLink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm font-bold text-brand-dark underline">
            Share a review on Google <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </a>
        )}
        {open && (
          <button type="button" className="block text-xs font-semibold text-ink-3 underline" onClick={() => setEditing(true)}>
            Change rating
          </button>
        )}
      </div>
    );

  return (
    <div className="space-y-2">
      <p className="font-extrabold">How did {name} do?</p>
      <Stars value={stars} onPick={setStars} disabled={saving} />
      {stars > 0 && (
        <>
          <label className="block">
            <span className="sr-only">Comment</span>
            <textarea
              value={comment}
              maxLength={1000}
              rows={2}
              onChange={(e) => setComment(e.target.value)}
              placeholder={stars <= 3 ? "What could have been better? Only BrightClean sees this." : "Anything you'd like to add? (optional)"}
              className="w-full rounded-xl border border-line bg-surface-2 p-3 text-sm"
            />
          </label>
          <p className="text-xs text-ink-3">{name} sees your stars, not your comment.</p>
          <ErrorNote>{error}</ErrorNote>
          <Button size="sm" loading={saving} onClick={save}>
            {review ? "Save rating" : "Send rating"}
          </Button>
        </>
      )}
    </div>
  );
}

function TipBlock({ job, name, onTipped }: { job: Job; name: string; onTipped: () => void }) {
  const price = Number(job.estimated_price) || 0;
  const presets = tipPresets(price);
  const [choice, setChoice] = useState<number | "custom" | null>(null);
  const [custom, setCustom] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const picked = choice === "custom" ? parseTip(custom, price) : choice === null ? null : { amount: presets[choice].amount };
  const amount = picked && "amount" in picked ? picked.amount : null;

  async function send() {
    if (amount === null) return;
    setSending(true);
    setError(null);
    const { data, error: e } = await supabase().rpc("tip_job", { p_job_id: job.id, p_amount: amount });
    setSending(false);
    if (e) return setError(errMsg(e));
    const pending = (data as { status?: string } | null)?.status === "pending";
    setDone(pending ? `Charging ${money(amount)} to your card. ${name} gets all of it.` : `${money(amount)} sent to ${name}. Thank you!`);
    onTipped();
  }

  if (done)
    return (
      <p className="flex items-center gap-2 text-sm font-semibold text-emerald-700">
        <HandCoins className="h-4 w-4" aria-hidden /> {done}
      </p>
    );

  return (
    <div className="space-y-2">
      <p className="font-extrabold">Leave {name} a tip?</p>
      <p className="text-xs text-ink-3">Optional. All of it goes to {name}.</p>
      <div className="grid grid-cols-4 gap-2">
        {presets.map((p, i) => (
          <button
            key={p.percent}
            type="button"
            onClick={() => setChoice(i)}
            aria-pressed={choice === i}
            className={clsx("rounded-xl border px-2 py-2 text-center", choice === i ? "border-brand bg-brand-soft" : "border-line")}
          >
            <span className="block text-sm font-extrabold">{money(p.amount)}</span>
            <span className="block text-[11px] text-ink-3">{p.percent}%</span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => setChoice("custom")}
          aria-pressed={choice === "custom"}
          className={clsx("rounded-xl border px-2 py-2 text-sm font-bold", choice === "custom" ? "border-brand bg-brand-soft" : "border-line")}
        >
          Other
        </button>
      </div>
      {choice === "custom" && (
        <label className="block">
          <span className="text-xs font-semibold text-ink-2">Amount (up to {money(maxTip(price))})</span>
          <input
            inputMode="decimal"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            placeholder="$"
            className="mt-1 w-full rounded-xl border border-line bg-surface-2 p-3 text-sm"
          />
          {custom && picked && "error" in picked && <span className="mt-1 block text-xs text-danger">{picked.error}</span>}
        </label>
      )}
      <ErrorNote>{error}</ErrorNote>
      <Button size="sm" disabled={amount === null} loading={sending} onClick={send}>
        {amount === null ? "Choose an amount" : `Tip ${money(amount)}`}
      </Button>
    </div>
  );
}
