"use client";

import { usePathname } from "next/navigation";
import { pageTitle } from "@/lib/pageTitle";

/**
 * The browser tab title for the current page (1.9.0; 1.9.1 fix).
 *
 * 1.9.0 set `document.title` in an effect. That worked when moving between pages, but on a full
 * page load Next.js streams the root layout's `metadata.title` in after hydration, which put the
 * marketing title back over it. Now this renders the `<title>` itself (React 19 hoists it into
 * <head>, on the server and the client), and the root layout no longer sets one, so there is one
 * source and it is right from the first byte.
 */
export function TitleSync() {
  const pathname = usePathname();
  return <title>{pageTitle(pathname)}</title>;
}
