"use client";

import { useEffect } from "react";

/**
 * Installs /sw.js on every device, so the app can open without a connection.
 * Turning alerts on registers the same file (lib/push-client.ts); doing it twice
 * is harmless.
 */
export default function RegisterWorker() {
  useEffect(() => {
    // Not in development, where files change without changing their names.
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    // After the page has loaded, so it doesn't compete with the board for a slow
    // connection.
    const register = () => {
      navigator.serviceWorker.register("/sw.js").catch((err) => console.warn("[offline] not available:", err));
    };
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });
    return () => window.removeEventListener("load", register);
  }, []);
  return null;
}
