import type { Metadata } from "next";
import AccessGate from "@/components/AccessGate";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "People · BelterHub", robots: { index: false } };

// Who can use the board. Opening this page proves nothing by itself: every
// /api/admin call checks the device's flag in the database.
export default function AdminPage() {
  return <AccessGate view="admin" />;
}
