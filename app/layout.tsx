import type { Metadata, Viewport } from "next";
import RegisterWorker from "@/components/RegisterWorker";
import Splash from "@/components/Splash";
import "./globals.css";

export const metadata: Metadata = {
  title: "BelterHub",
  description: "Live volunteer brigade pager incident board",
  manifest: "/manifest.webmanifest",
  // iOS reads this (not the manifest) to run the home-screen app full-screen
  // and to know it's installable — a prerequisite for web push on iPhone.
  appleWebApp: {
    capable: true,
    title: "BelterHub",
    statusBarStyle: "black-translucent",
  },
  // The browser-tab icon is app/icon.png. scripts/icons.mjs draws them all.
  icons: {
    apple: { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
  },
  // Next only writes the standard name for `capable`; iOS before 17 knows this one.
  other: { "apple-mobile-web-app-capable": "yes" },
};

export const viewport: Viewport = {
  // The topbar's colour, so an Android status bar runs into it.
  themeColor: "#0d0d0d",
  width: "device-width",
  initialScale: 1,
  // The installed app runs under a translucent status bar (appleWebApp above),
  // which hands us the whole screen — including the parts behind the notch and
  // the home indicator. `cover` is what makes the safe-area insets meaningful;
  // app/styles pads the topbar, the lists and the dialogs by them.
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    // Splash may add a class before React arrives.
    <html lang="en-AU" suppressHydrationWarning>
      <body>
        <Splash />
        {children}
        <RegisterWorker />
      </body>
    </html>
  );
}
