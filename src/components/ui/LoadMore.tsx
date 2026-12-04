"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui";

/**
 * "Load more" for a long list: a real button (keyboard, screen readers, browsers without
 * IntersectionObserver) that also presses itself when it scrolls into view.
 */
export function LoadMore({
  onMore,
  loading,
  label = "Load more",
  auto = true,
  className,
}: {
  onMore: () => void;
  loading?: boolean;
  label?: string;
  /** Load automatically when the button comes within a screen of the viewport. */
  auto?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const more = useRef(onMore);
  more.current = onMore;
  useEffect(() => {
    const el = ref.current;
    if (!auto || loading || !el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && more.current(), { rootMargin: "600px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [auto, loading]);
  return (
    <div ref={ref} className={className ?? "pt-1"}>
      <Button variant="secondary" full loading={loading} onClick={onMore}>
        {loading ? "Loading…" : label}
      </Button>
    </div>
  );
}

/** "Show 30 more" / "Show the last 7". */
export const moreLabel = (rest: number, size: number) => (rest <= size ? `Show the last ${rest}` : `Show ${size} more`);
