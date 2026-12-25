import AccessGate from "@/components/AccessGate";

export const dynamic = "force-dynamic";

// The board is gated behind per-member invite links (AccessGate). We don't
// prefetch incidents server-side: prefetching would embed private incident data
// in the HTML before the device's session has been checked. AccessGate renders the board only once
// the device's invite token exchanges for a valid session; the board then loads
// incidents via the authed /api/incidents fetch.
export default function Page() {
  return <AccessGate />;
}
