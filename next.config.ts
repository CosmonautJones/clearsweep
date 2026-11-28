import type { NextConfig } from "next";

const isLive = process.env.NEXT_PUBLIC_APP_MODE === "live";

const nextConfig: NextConfig = {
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
