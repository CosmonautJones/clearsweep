"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { AlertCircle, MessageCircle, SendHorizontal } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Sheet } from "@/components/ui/Sheet";
import { ErrorNote, Spinner } from "@/components/ui";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import { BUSINESS_NAME, senderLabel } from "@/lib/chat";
import type { JobPerson, Message } from "@/lib/types";

const seenKey = (jobId: string) => `cs-chat-seen-${jobId}`;
const markSeen = (jobId: string) => {
  try {
    localStorage.setItem(seenKey(jobId), new Date().toISOString());
  } catch {
    /* private mode — ignore */
  }
};
const lastSeen = (jobId: string) => {
  try {
    return localStorage.getItem(seenKey(jobId));
  } catch {
    return null;
  }
};

const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return "Today";
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
};

/** Floating chat button (with unread dot) that opens the real-time chat sheet for a job. */
export function ChatButton({
  jobId,
  otherPartyName,
  className,
  inline,
}: {
  jobId: string;
  otherPartyName: string;
  className?: string;
  /** Render in-flow (e.g. inside a sticky action bar) instead of as a floating button over the content. */
  inline?: boolean;
}) {
  const { session } = useAuth();
  const me = session?.user.id;
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;

  // On mount: is the newest message from the other party newer than what we last saw?
  useEffect(() => {
    if (!jobId || !me) return;
    let alive = true;
    supabase()
      .from("messages")
      .select("sender_id, created_at")
      .eq("job_id", jobId)
      .order("created_at", { ascending: false })
      .limit(1)
      .then(({ data }) => {
        const last = data?.[0] as Pick<Message, "sender_id" | "created_at"> | undefined;
        if (!alive || !last || last.sender_id === me) return;
        const seen = lastSeen(jobId);
        if (!seen || new Date(last.created_at) > new Date(seen)) setUnread(true);
      });
    return () => {
      alive = false;
    };
  }, [jobId, me]);

  useRealtime(
    jobId ? [{ table: "messages", filter: `job_id=eq.${jobId}` }] : [],
    (p) => {
      if (p.eventType !== "INSERT" || openRef.current) return;
      if (p.new.sender_id && p.new.sender_id !== me) setUnread(true);
    },
    [jobId, me],
  );

  const show = () => {
    setUnread(false);
    markSeen(jobId);
    setOpen(true);
  };
  const hide = useCallback(() => {
    markSeen(jobId);
    setOpen(false);
  }, [jobId]);

  return (
    <>
      <button
        onClick={show}
        aria-label={`Chat with ${otherPartyName}${unread ? " (new message)" : ""}`}
        className={clsx(
          inline
            ? "relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 border-brand/30 bg-white text-brand transition hover:bg-brand-soft active:scale-95"
            : "fixed bottom-[calc(4rem+var(--cs-bar-h,1.25rem)+0.75rem+env(safe-area-inset-bottom))] right-[max(1rem,calc(50vw-13rem))] z-[600] flex h-14 w-14 items-center justify-center rounded-full bg-brand text-white shadow-lg shadow-brand/30 transition hover:bg-brand-dark active:scale-95 max-[379px]:h-12 max-[379px]:w-12",
          className,
        )}
      >
        {/* Floating: sits 0.75rem above the bottom nav, or above an ActionBar via --cs-bar-h when one is shown. */}
        <MessageCircle className={inline ? "h-5 w-5" : "h-6 w-6"} />
        {unread && (
          <span className="absolute right-0.5 top-0.5 flex h-4 w-4">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-danger opacity-60" />
            <span className="relative inline-flex h-4 w-4 rounded-full border-2 border-white bg-danger" />
          </span>
        )}
      </button>
      <ChatDrawer jobId={jobId} otherPartyName={otherPartyName} open={open} onClose={hide} />
    </>
  );
}

/** Real-time chat bottom sheet for a job. `asOwner`: the business owner's view (writes as BrightClean, sees who said what). */
export function ChatDrawer({
  jobId,
  otherPartyName,
  open,
  onClose,
  asOwner,
}: {
  jobId: string;
  otherPartyName: string;
  open: boolean;
  onClose: () => void;
  asOwner?: boolean;
}) {
  if (!open) return null;
  return <ChatSheet jobId={jobId} otherPartyName={otherPartyName} onClose={onClose} asOwner={!!asOwner} />;
}

type Pending = { tempId: string; content: string; created_at: string; failed?: boolean };

function ChatSheet({ jobId, otherPartyName, onClose, asOwner }: { jobId: string; otherPartyName: string; onClose: () => void; asOwner: boolean }) {
  const { session } = useAuth();
  const me = session?.user.id;
  const [messages, setMessages] = useState<Message[]>([]);
  const [people, setPeople] = useState<JobPerson[]>([]);
  const [peopleReady, setPeopleReady] = useState(false);
  const [pending, setPending] = useState<Pending[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const { data, error: e } = await supabase()
      .from("messages")
      .select("*")
      .eq("job_id", jobId)
      .order("created_at", { ascending: true });
    if (e) setError(errMsg(e));
    else {
      setError(null);
      setMessages((data as Message[]) ?? []);
    }
    setLoading(false);
  }, [jobId]);

  useEffect(() => {
    load();
  }, [load]);

  // The job's customer and cleaner, for the sender labels (a new cleaner may be assigned mid-chat).
  const senders = [...new Set(messages.map((m) => m.sender_id))].sort().join(",");
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Until the names are known nobody is labelled: a failed lookup must never make the cleaner's
    // messages read as the business's. A failed lookup is retried a few times.
    const fetchPeople = (attempt: number) => {
      supabase()
        .rpc("job_people", { p_job_id: jobId })
        .then(({ data, error: e }) => {
          if (!alive) return;
          if (!e && Array.isArray(data)) {
            setPeople(data as JobPerson[]);
            setPeopleReady(true);
          } else if (attempt < 3) {
            timer = setTimeout(() => fetchPeople(attempt + 1), 1500 * (attempt + 1));
          }
        });
    };
    fetchPeople(0);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, senders]);

  useRealtime(
    [{ table: "messages", filter: `job_id=eq.${jobId}` }],
    (p) => {
      if (p.eventType === "INSERT" && p.new.id) {
        const m = p.new as unknown as Message;
        setMessages((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
        // Our own echo can beat the insert response — drop the matching optimistic bubble.
        if (m.sender_id === me) {
          setPending((prev) => {
            const i = prev.findIndex((x) => !x.failed && x.content === m.content);
            return i < 0 ? prev : prev.filter((_, j) => j !== i);
          });
        }
      } else load();
    },
    [jobId, load],
  );

  const count = messages.length + pending.length;
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: count > 0 ? "smooth" : "auto", block: "end" });
  }, [count]);

  const send = async (content: string, tempId?: string) => {
    const text = content.trim();
    if (!text || !me) return;
    const id = tempId ?? `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setPending((prev) =>
      tempId
        ? prev.map((p) => (p.tempId === id ? { ...p, failed: false } : p))
        : [...prev, { tempId: id, content: text, created_at: new Date().toISOString() }],
    );
    const { data, error: e } = await supabase()
      .from("messages")
      .insert({ job_id: jobId, sender_id: me, content: text })
      .select()
      .single();
    if (e || !data) {
      setPending((prev) => prev.map((p) => (p.tempId === id ? { ...p, failed: true } : p)));
      return;
    }
    const m = data as Message;
    setMessages((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
    setPending((prev) => prev.filter((p) => p.tempId !== id));
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    send(text);
    inputRef.current?.focus();
  };

  type Row = { key: string; mine: boolean; from: string; content: string; created_at: string; state?: "sending" | "failed"; tempId?: string };
  const rows: Row[] = [
    ...messages.map((m) => ({ key: m.id, mine: m.sender_id === me, from: m.sender_id, content: m.content, created_at: m.created_at })),
    ...pending.map((p) => ({
      key: p.tempId,
      mine: true,
      from: me ?? "",
      content: p.content,
      created_at: p.created_at,
      state: (p.failed ? "failed" : "sending") as Row["state"],
      tempId: p.tempId,
    })),
  ];

  const labelled = new Set(messages.filter((m) => m.sender_id !== me).map((m) => m.sender_id)).size > 1;

  return (
    <Sheet
      open
      tall
      onClose={onClose}
      title={
        <div className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-soft text-sm font-bold text-brand-dark">
            {otherPartyName.trim().charAt(0).toUpperCase() || "?"}
          </span>
          <div className="min-w-0 leading-tight">
            <div className="line-clamp-2 text-base font-bold">{otherPartyName}</div>
            <div className="flex items-center gap-1 text-xs font-medium text-ink-3">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand" /> {asOwner ? `You write as ${BUSINESS_NAME}` : "Live chat"}
            </div>
          </div>
        </div>
      }
      footer={
        <form onSubmit={onSubmit} className="flex items-center gap-2">
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={2000}
            placeholder={asOwner ? `Message as ${BUSINESS_NAME}…` : `Message ${otherPartyName.split(" ")[0]}…`}
            className="h-12 min-w-0 flex-1 rounded-full border border-line bg-surface-2 px-4 text-[15px] outline-none focus:border-brand focus:bg-white"
            enterKeyHint="send"
          />
          <button
            type="submit"
            disabled={!draft.trim() || !me}
            aria-label="Send"
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand text-white transition hover:bg-brand-dark active:scale-95 disabled:opacity-40"
          >
            <SendHorizontal className="h-5 w-5" />
          </button>
        </form>
      }
    >
      {loading ? (
        <div className="flex h-full items-center justify-center">
          <Spinner />
        </div>
      ) : rows.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-brand-soft text-brand">
            <MessageCircle className="h-7 w-7" />
          </span>
          <p className="font-semibold">No messages yet</p>
          <p className="text-sm text-ink-3">
            {asOwner
              ? `Anything you send goes to the customer and the assigned cleaner, from ${BUSINESS_NAME}.`
              : `Say hi to ${otherPartyName} — gate codes, pets, parking, anything useful.`}
          </p>
          <ErrorNote>{error}</ErrorNote>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 pt-1">
          <ErrorNote>{error}</ErrorNote>
          {rows.map((r, i) => {
            const prev = rows[i - 1];
            const newDay = !prev || new Date(prev.created_at).toDateString() !== new Date(r.created_at).toDateString();
            const grouped = prev && !newDay && prev.from === r.from;
            // Name the sender whenever it could be unclear: the owner's view, more than one other
            // person in the thread, or a message from the business.
            const label = peopleReady && !r.mine && !grouped && (asOwner || labelled || !people.some((p) => p.id === r.from)) ? senderLabel(r.from, people, asOwner) : null;
            return (
              <div key={r.key}>
                {newDay && (
                  <div className="my-2 text-center text-[11px] font-semibold uppercase tracking-wider text-ink-3">
                    {dayLabel(r.created_at)}
                  </div>
                )}
                <div className={clsx("flex flex-col", r.mine ? "items-end" : "items-start", grouped ? "mt-0" : "mt-1.5")}>
                  {label && <div className="mb-0.5 max-w-[80%] truncate px-1 text-[11px] font-semibold text-ink-3">{label}</div>}
                  <div
                    className={clsx(
                      "max-w-[80%] whitespace-pre-wrap break-words px-3.5 py-2 text-[15px] leading-snug",
                      r.mine
                        ? "rounded-2xl rounded-br-md bg-brand text-white"
                        : "rounded-2xl rounded-bl-md bg-surface-2 text-ink",
                      r.state === "sending" && "opacity-70",
                      r.state === "failed" && "bg-red-100 text-danger",
                    )}
                  >
                    {r.content}
                  </div>
                  <div className="mt-0.5 px-1 text-[11px] text-ink-3">
                    {r.state === "failed" ? (
                      <button
                        className="flex items-center gap-1 font-semibold text-danger"
                        onClick={() => r.tempId && send(r.content, r.tempId)}
                      >
                        <AlertCircle className="h-3 w-3" /> Not sent · Tap to retry
                      </button>
                    ) : r.state === "sending" ? (
                      "Sending…"
                    ) : (
                      clock(r.created_at)
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <div ref={endRef} />
    </Sheet>
  );
}
