"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { pageTitle } from "@/lib/pageTitle";

/** Keeps the browser tab title in step with the page (1.9.0). */
export function TitleSync() {
  const pathname = usePathname();
  useEffect(() => {
    document.title = pageTitle(pathname);
  }, [pathname]);
  return null;
}
