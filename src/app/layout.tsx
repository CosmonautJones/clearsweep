import type { Metadata, Viewport } from "next";
import "@fontsource-variable/inter";
import "./globals.css";
import "./splash.css";
import "leaflet/dist/leaflet.css";
import { AuthProvider } from "@/components/providers/AuthProvider";
import { RegisterSW } from "@/components/RegisterSW";
import { TitleSync } from "@/components/TitleSync";
import { THEME_BOOT_SCRIPT } from "@/lib/themeList";
import { COLOR_MODE_BOOT_SCRIPT } from "@/lib/colorMode";
import { SPLASH_BOOT_SCRIPT } from "@/lib/brand";
import { Splash } from "@/components/brand/Splash";

// No `title` here: TitleSync renders the tab title for every page (see the note there).
export const metadata: Metadata = {
  description: "Transparent, photo-documented home cleaning. Book in minutes, watch it happen live.",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "ScrubSite", statusBarStyle: "default" },
  icons: { icon: "/icons/icon.svg", apple: "/icons/apple-touch-icon.png" },
  openGraph: {
    title: "ScrubSite — See every room get clean",
    description: "Transparent, photo-documented home cleaning. Book in minutes, watch it happen live.",
    siteName: "ScrubSite",
    images: [{ url: "/brand/scrubsite-og.png", width: 1200, height: 630, alt: "ScrubSite" }],
  },
  twitter: { card: "summary_large_image", images: ["/brand/scrubsite-og.png"] },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#3ec0fc",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        {/* Theme and light/dark boot run during parse (no flash of the default color or a white page in dark mode). It lives at the top of <body>, not in
            <head>: a React-rendered inline <script> in <head> raced webpack's chunk <script> inserts/removals during
            head hydration and intermittently threw hydration error #418. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT + COLOR_MODE_BOOT_SCRIPT + SPLASH_BOOT_SCRIPT }} />
        {/* Opening animation (scrubber + bubble trail reveal). Plays once per tab; ?splash=on forces it, ?splash=off skips it. */}
        <Splash />
        <AuthProvider>{children}</AuthProvider>
        <RegisterSW />
        <TitleSync />
      </body>
    </html>
  );
}
