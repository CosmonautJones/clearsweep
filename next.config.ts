import type { NextConfig } from "next";

const isLive = process.env.NEXT_PUBLIC_APP_MODE === "live";

// 'unsafe-inline' in script-src is a deliberate choice (reviewed in 1.9.0): Next.js streams its page
// data in inline <script> tags and the app's theme boot script runs inline before paint. A nonce-based
// policy would remove it, but every page would then have to render per request (no static pages, no CDN
// cache), which costs speed for a client-rendered app whose data is guarded by the database (RLS), not by
// the page. frame-ancestors, object-src, base-uri and form-action stay locked down.
const csp = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "script-src 'self' 'unsafe-inline' https://js.stripe.com https://vercel.live",
  "style-src 'self' 'unsafe-inline' https://vercel.live",
  "img-src 'self' data: blob: https://*.supabase.co https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://vercel.live https://vercel.com",
  "font-src 'self' data: https://assets.vercel.com",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://api.stripe.com https://m.stripe.network https://r.stripe.com https://hooks.stripe.com https://vercel.live wss://ws-us3.pusher.com",
  "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://vercel.live",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(self), geolocation=(self), microphone=(), payment=(self \"https://js.stripe.com\")" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/(.*)", headers: securityHeaders },
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
  // The public demo has no accounts: its sign-in screens are the live app's only.
  async redirects() {
    if (isLive) return [];
    return ["/login", "/signup", "/forgot-password", "/reset-password", "/invite/:token*"].map((source) => ({
      source,
      destination: "/",
      permanent: false,
    }));
  },
};

export default nextConfig;
