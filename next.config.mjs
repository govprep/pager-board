import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { securityHeaders } from "./security-headers.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/api/:path*", headers: [{ key: "Cache-Control", value: "private, no-store" }] },
      {
        source: "/:path*",
        headers: securityHeaders({
          // Baked in at build time, exactly like the copy inlined in the client
          // bundle, so the policy and the code always name the same project.
          supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
          dev: process.env.NODE_ENV !== "production",
          // Report-Only until this is set; see security-headers.mjs.
          enforce: process.env.CSP_ENFORCE === "1",
        }),
      },
    ];
  },
  // Pin the workspace root so Turbopack ignores the parent-dir lockfile.
  turbopack: { root: __dirname },
};

export default nextConfig;
