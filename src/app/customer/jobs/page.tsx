"use client";

import Link from "next/link";
import { ClipboardList, Plus } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { useMyJobs, type JobWithRooms } from "@/components/customer/data";
import { JobCard } from "@/components/customer/JobCard";

const ACTIVE = ["in_progress", "touch_up", "scope_adjustment_pending"];
const UPCOMING = ["open", "accepted"];

export default function MyCleansPage() {
  const { session } = useAuth();
  const { jobs, error } = useMyJobs(session?.user.id);

  if (jobs === null) return <PageLoader />;

  const bySoonest = (a: JobWithRooms, b: JobWithRooms) => a.scheduled_window.localeCompare(b.scheduled_window);
  const review = jobs.filter((j) => j.status === "pending_review").sort(bySoonest);
  const active = jobs.filter((j) => ACTIVE.includes(j.status)).sort(bySoonest);
  const upcoming = jobs.filter((j) => UPCOMING.includes(j.status)).sort(bySoonest);
  const past = jobs
    .filter((j) => j.status === "completed" || j.status === "cancelled")
    .sort((a, b) =>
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
          <Section title={`Past · ${past.length}`} jobs={past} empty="Completed and cancelled cleans show up here." />
        </>
      )}
    </div>
  );
}

function Section({ title, jobs, empty }: { title: string; jobs: JobWithRooms[]; empty?: string }) {
  return (
    <>
      <SectionTitle>{title}</SectionTitle>
      {jobs.length ? (
        <div className="space-y-2.5">
          {jobs.map((j) => (
            <JobCard key={j.id} job={j} />
          ))}
        </div>
      ) : (
        <p className="rounded-2xl bg-white px-4 py-5 text-center text-sm text-ink-3">{empty}</p>
      )}
    </>
  );
}
