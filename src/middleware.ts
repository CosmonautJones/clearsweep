import { NextResponse, type NextRequest } from "next/server";
import { pageGuard } from "@/lib/pageGuard";

/**
 * 1.9.0: sends signed-out and wrong-role visitors away before a role area renders, so nobody sees
 * another role's page shell first. Reads cookies only (see src/lib/pageGuard.ts); the database
 * still guards the data, and the in-app guard still runs.
 */
export function middleware(request: NextRequest) {
  const to = pageGuard({
    path: request.nextUrl.pathname,
    get: (name) => request.cookies.get(name)?.value,
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
    live: process.env.NEXT_PUBLIC_APP_MODE === "live",
  });
  if (!to) return NextResponse.next();
  return NextResponse.redirect(new URL(to, request.url));
}

export const config = {
  matcher: ["/customer/:path*", "/crew/:path*", "/owner/:path*"],
};
