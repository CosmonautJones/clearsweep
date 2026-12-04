"use client";

import { useState } from "react";
import Link from "next/link";
import { ClipboardList, Plus } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { useMyJobs, type JobWithRooms } from "@/components/customer/data";
import { JobCard } from "@/components/customer/JobCard";
import { LoadMore, moreLabel } from "@/components/ui/LoadMore";
import { PAGE_SIZE, visibleSlice } from "@/lib/jobsList";

const ACTIVE = ["in_progress", "touch_up", "scope_adjustment_pending"];
const UPCOMING = ["open", "accepted"];

export default function MyCleansPage() {
  const { session } = useAuth();
  const { jobs, error, paged, pastHasMore, loadMorePast, loadingMorePast } = useMyJobs(session?.user.id);

  if (jobs === null) return <PageLoader />;

  const bySoonest = (a: JobWithRooms, b: JobWithRooms) => a.scheduled_window.localeCompare(b.scheduled_window);
  const review = jobs.filter((j) => j.status === "pending_review").sort(bySoonest);
  const active = jobs.filter((j) => ACTIVE.includes(j.status)).sort(bySoonest);
  const upcoming = jobs.filter((j) => UPCOMING.includes(j.status)).sort(bySoonest);
  const finished = jobs.filter((j) => j.status === "completed" || j.status === "cancelled");
  // Pages from the database are already in order (newest scheduled first) and must stay in it, or a
  // later page would shuffle rows already on screen. A full list is sorted by when each clean ended.
  const past = paged
    ? finished
    : finished.sort((a, b) =>
        (b.completed_at ?? b.cancelled_at ?? b.scheduled_window).localeCompare(a.completed_at ?? a.cancelled_at ?? a.scheduled_window),
      );

  return (
    <div>
      <div className="flex items-center justify-between px-1 pt-1">
        <h1 className="text-2xl font-extrabold tracking-tight">My Cleans</h1>
        <Link
          href="/customer/book"
          className="flex h-10 items-center gap-1 rounded-full bg-brand px-4 text-sm font-bold text-white hover:bg-brand-dark"
        >
          <Plus className="h-4 w-4" /> Book
        </Link>
      </div>

      <div className="mt-3">
        <ErrorNote>{error}</ErrorNote>
      </div>

      {jobs.length === 0 ? (
        <EmptyState
          icon={<ClipboardList className="h-10 w-10" />}
          title="No cleans yet"
          body="Book your Baseline Deep Clean: photograph each room and get a transparent price in minutes."
          action={
            <Link href="/customer/book" className="inline-flex h-11 items-center rounded-full bg-brand px-5 font-semibold text-white">
              Book a clean
            </Link>
          }
        />
      ) : (
        <>
          {review.length > 0 && <Section title={`Needs your review · ${review.length}`} jobs={review} />}
          <Section title={`Active · ${active.length}`} jobs={active} empty="No clean in progress right now." />
          <Section title={`Upcoming · ${upcoming.length}`} jobs={upcoming} empty="Nothing scheduled." />
          <Section
            paged={!paged}
            // With more pages to come the number on screen isn't the total, so it isn't shown as one.
            title={pastHasMore ? "Past" : `Past · ${past.length}`}
            jobs={past}
            empty="Completed and cancelled cleans show up here."
            more={pastHasMore ? <LoadMore auto={false} className="pt-3" label="Show more past cleans" loading={loadingMorePast} onMore={loadMorePast} /> : null}
          />
        </>
      )}
    </div>
  );
}

/** `paged`: 30 at a time with "Show more" (a plan member's past cleans add up to dozens a year). */
function Section({ title, jobs, empty, paged, more }: { title: string; jobs: JobWithRooms[]; empty?: string; paged?: boolean; more?: React.ReactNode }) {
  const [pages, setPages] = useState(1);
  const { shown, rest } = paged ? visibleSlice(jobs, pages) : { shown: jobs, rest: 0 };
  return (
    <>
      <SectionTitle>{title}</SectionTitle>
      {jobs.length ? (
        <>
          <div className="space-y-2.5">
            {shown.map((j) => (
              <JobCard key={j.id} job={j} />
            ))}
          </div>
          {rest > 0 && <LoadMore auto={false} className="pt-3" label={moreLabel(rest, PAGE_SIZE)} onMore={() => setPages((n) => n + 1)} />}
          {more}
        </>
      ) : (
        <p className="rounded-2xl bg-white px-4 py-5 text-center text-sm text-ink-3">{empty}</p>
      )}
    </>
  );
}
