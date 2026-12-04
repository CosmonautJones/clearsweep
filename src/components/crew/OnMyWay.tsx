"use client";

import { useState } from "react";
import clsx from "clsx";
import { Car } from "lucide-react";
import { Button, Card, ErrorNote } from "@/components/ui";
import { errMsg } from "@/lib/format";
import { canSayOnTheWay, firstName } from "@/lib/thanks";
import type { Job } from "@/lib/types";
import { onTheWay } from "./crewActions";

const ETAS = [10, 20, 30, 45, 60] as const;

/**
 * "I'm on my way" (0.8): tells the customer in the app, by push and email, and by text when they
 * turned texts on. Open from 3 h before the arrival window to 3 h after it starts; sending again
 * within 10 minutes updates the same message instead of sending a second one.
 */
export function OnMyWay({ job, customerName, onSent }: { job: Job; customerName: string; onSent: () => void }) {
  const [eta, setEta] = useState<number | null>(20);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentAt, setSentAt] = useState<string | null>(job.on_the_way_at ?? null);
  if (!canSayOnTheWay(job)) return null;
  const who = firstName(customerName);
  const name = who === "your cleaner" ? "the customer" : who;

  async function send() {
    setBusy(true);
    setError(null);
    try {
      await onTheWay(job.id, eta);
      setSentAt(new Date().toISOString());
      onSent();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-start gap-3">
        <Car className="h-6 w-6 shrink-0 text-brand" aria-hidden />
        <div>
          <p className="font-extrabold">Heading there?</p>
          <p className="text-sm text-ink-2">
            {sentAt
              ? `${name.charAt(0).toUpperCase()}${name.slice(1)} knows you're on the way (sent ${new Date(sentAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}). Send again to update the time.`
              : `Let ${name} know you're on the way and when you'll get there.`}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Arriving in">
        {ETAS.map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={eta === m}
            onClick={() => setEta(m)}
            className={clsx("rounded-full border px-3 py-1.5 text-sm font-bold", eta === m ? "border-brand bg-brand-soft text-brand-dark" : "border-line")}
          >
            {m} min
          </button>
        ))}
        <button
          type="button"
          role="radio"
          aria-checked={eta === null}
          onClick={() => setEta(null)}
          className={clsx("rounded-full border px-3 py-1.5 text-sm font-bold", eta === null ? "border-brand bg-brand-soft text-brand-dark" : "border-line")}
        >
          No time
        </button>
      </div>
      <ErrorNote>{error}</ErrorNote>
      <Button variant="secondary" full loading={busy} onClick={send}>
        <Car className="h-4 w-4" /> {sentAt ? "Update" : "I'm on my way"}
      </Button>
    </Card>
  );
}
