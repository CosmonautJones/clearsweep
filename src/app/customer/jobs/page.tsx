"use client";

import Link from "next/link";
import { ClipboardList, Plus } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { useMyJobs } from "@/components/customer/data";
import { JobCard } from "@/components/customer/JobCard";

export default function MyCleansPage() {
  const { session } = useAuth();
  const { jobs, error } = useMyJobs(session?.user.id);

  if (jobs === null) return <PageLoader />;

  const active = jobs.filter((j) => j.status !== "completed");
  const past = jobs
    .filter((j) => j.status === "completed")
    .sort((a, b) => (b.completed_at ?? b.scheduled_window).localeCompare(a.completed_at ?? a.scheduled_window));

  return (
    <div>
      <div className="flex items-center justify-between px-1 pt-1">
        <h1 className="text-2xl font-extrabold tracking-tight">My Cleans</h1>
        <Link
          href="/customer/book"
          className="flex h-9 items-center gap-1 rounded-full bg-brand px-3.5 text-sm font-semibold text-white hover:bg-brand-dark"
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
          body="Book your first clean — photograph each room and get a transparent price in minutes."
          action={
            <Link
              href="/customer/book"
              className="inline-flex h-11 items-center rounded-full bg-brand px-5 font-semibold text-white"
            >
              Book a clean
            </Link>
          }
        />
      ) : (
        <>
          <SectionTitle>Active · {active.length}</SectionTitle>
          {active.length ? (
            <div className="space-y-2.5">
              {active.map((j) => (
                <JobCard key={j.id} job={j} />
              ))}
            </div>
          ) : (
            <p className="rounded-2xl bg-white px-4 py-5 text-center text-sm text-ink-3">No active cleans right now.</p>
          )}

          <SectionTitle>Past · {past.length}</SectionTitle>
          {past.length ? (
            <div className="space-y-2.5">
              {past.map((j) => (
                <JobCard key={j.id} job={j} />
              ))}
            </div>
          ) : (
            <p className="rounded-2xl bg-white px-4 py-5 text-center text-sm text-ink-3">Completed cleans show up here.</p>
          )}
        </>
      )}
    </div>
  );
}
