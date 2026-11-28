"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { Bell, BellOff, CheckCheck } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, EmptyState, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { timeAgo } from "@/lib/format";
import { badgeLabel } from "@/lib/notify/inbox";
import { notificationTarget } from "@/lib/notify/paths";
import type { AppNotification } from "@/lib/types";
import { kindLook, kindTitle, TONE_CLASS } from "./kinds";
import { useNotifications } from "./useNotifications";

/**
 * Header bell + notifications sheet, for every role in both modes. Renders nothing until the first
 * read succeeds, so a database without the notifications table simply has no bell.
 */
export function NotificationBell() {
  const { session, profile } = useAuth();
  const router = useRouter();
  const uid = profile && profile.id === session?.user.id ? profile.id : undefined;
  const { availability, items, unread, hasMore, loadingMore, error, showMore, markRead } = useNotifications(uid);
  const [open, setOpen] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);

  if (!uid || availability !== "yes") return null;

  const badge = badgeLabel(unread);
  const openItem = (n: AppNotification) => {
    if (!n.read_at) void markRead([n.id]);
    const to = notificationTarget(profile?.role, n.job_id);
    if (to) {
      setOpen(false);
      router.push(to);
    }
  };
  const markAll = async () => {
    setMarkingAll(true);
    try {
      await markRead(null);
    } finally {
      setMarkingAll(false);
    }
  };

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-2 hover:bg-surface-2"
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        aria-haspopup="dialog"
        title="Notifications"
      >
        <Bell className="h-5 w-5" />
        {badge && (
          <span
            aria-hidden
            className="absolute right-0.5 top-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-brand px-1 text-[10px] font-extrabold leading-none text-white ring-2 ring-white"
          >
            {badge}
          </span>
        )}
      </button>

      <Sheet open={open} onClose={() => setOpen(false)} title="Notifications" tall={items.length > 4}>
        <div className="space-y-3">
          <ErrorNote>{error}</ErrorNote>
          {items.length === 0 ? (
            !error && (
              <EmptyState
                icon={<BellOff className="h-9 w-9" />}
                title="You're all caught up"
                body="Updates about your cleans will show up here."
              />
            )
          ) : (
            <>
              <div className="flex min-h-10 items-center justify-between gap-2">
                <p role="status" className="text-sm font-semibold text-ink-3">
                  {unread ? `${unread} unread` : "All read"}
                </p>
                {unread > 0 && (
                  <button
                    onClick={markAll}
                    disabled={markingAll}
                    className="flex h-10 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm font-bold text-brand hover:bg-brand-soft/60 disabled:opacity-50"
                  >
                    <CheckCheck className="h-4 w-4" /> Mark all read
                  </button>
                )}
              </div>
              <ul className="-mx-2 space-y-0.5">
                {items.map((n) => {
                  const { icon: Icon, tone } = kindLook(n.kind);
                  const isUnread = !n.read_at;
                  return (
                    <li key={n.id}>
                      <button
                        onClick={() => openItem(n)}
                        className={clsx(
                          // `relative` keeps the visually-hidden "Unread" label inside the scrolling list.
                          "relative flex min-h-14 w-full items-start gap-3 rounded-2xl px-2 py-2.5 text-left hover:bg-surface-2",
                          isUnread && "bg-brand-soft/40",
                        )}
                      >
                        <span className={clsx("mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full", TONE_CLASS[tone])}>
                          <Icon className="h-[18px] w-[18px]" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className={clsx("block break-words text-[15px] leading-snug", isUnread ? "font-bold text-ink" : "font-semibold text-ink-2")}>
                            {kindTitle(n.kind, n.title)}
                          </span>
                          <span className="mt-0.5 block break-words text-sm leading-snug text-ink-2">{n.body}</span>
                          <span className="mt-1 block text-xs text-ink-3">{timeAgo(n.created_at)}</span>
                        </span>
                        {isUnread && (
                          <span className="mt-2 h-2.5 w-2.5 shrink-0 rounded-full bg-brand">
                            <span className="sr-only">Unread</span>
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {hasMore && (
                <Button variant="secondary" full loading={loadingMore} onClick={showMore}>
                  Show more
                </Button>
              )}
            </>
          )}
        </div>
      </Sheet>
    </>
  );
}
