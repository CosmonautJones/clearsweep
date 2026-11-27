import type { Metadata, Viewport } from "next";
import "@fontsource-variable/inter";
import "./globals.css";
import "leaflet/dist/leaflet.css";
import { AuthProvider } from "@/components/providers/AuthProvider";
import { RegisterSW } from "@/components/RegisterSW";
import { THEME_BOOT_SCRIPT } from "@/lib/themes";

export const metadata: Metadata = {
  title: "ClearSweep — See every room get clean",
  description: "Transparent, photo-documented home cleaning. Book in minutes, watch it happen live.",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "ClearSweep", statusBarStyle: "default" },
  icons: { icon: "/icons/icon.svg", apple: "/icons/icon-192.png" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  viewportFit: "cover",
  themeColor: "#eb1700",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body>
        <AuthProvider>{children}</AuthProvider>
        <RegisterSW />
      </body>
    </html>
  );
}
