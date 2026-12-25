"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import ConfirmDialog from "@/components/admin/ConfirmDialog";
import { alertsTurnedOff, pushSupported, isFollowing, followIncident, unfollowIncident } from "@/lib/push-client";

// Per-incident "Follow updates" toggle. Subscribing enables device push (if it
// isn't already) and registers this device to be notified when a unit is added
// to this incident. Hidden entirely when push isn't available.
type FollowState = "loading" | "off" | "on" | "busy" | "unsupported" | "error";

export default function FollowButton({ incidentNo }: { incidentNo: string }) {
  const [state, setState] = useState<FollowState>("loading");
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    let active = true;
    setState("loading");
    setError("");
    if (!pushSupported()) {
      setState("unsupported");
      return;
    }
    isFollowing(incidentNo).then((f) => {
      if (active) setState(f ? "on" : "off");
    }).catch(() => { if (active) setState("error"); });
    return () => { active = false; };
  }, [incidentNo]);

  if (state === "unsupported") return null;

  async function toggle() {
    const previous = state;
    setError("");
    try {
    if (state === "error") {
      setState("loading");
      setState(await isFollowing(incidentNo) ? "on" : "off");
      return;
    }
    if (state === "on") {
      setState("busy");
      const ok = await unfollowIncident(incidentNo);
      if (!ok) setError("Couldn't change follow settings. Try again.");
      setState(ok ? "off" : "on");
    } else if (state === "off") {
      // Following needs this device's alerts on, and that is all of them, not
      // just this job's. Someone who turned them off gets to say so first.
      if (alertsTurnedOff() && !asking) { setAsking(true); return; }
      setState("busy");
      const ok = await followIncident(incidentNo);
      if (!ok) setError("Couldn't follow this incident. Check notification permissions and try again.");
      setState(ok ? "on" : "off");
    }
    } catch {
      setState(previous);
      setError("Couldn't update follow settings. Please try again.");
    }
  }

  const busy = state === "busy" || state === "loading";
  const label =
    state === "on" ? "🔔 Following" :
    state === "error" ? "Retry follow status" :
    busy ? "…" :
    "🔔 Follow updates";

  return (
    <><button
      className={`follow-btn${state === "on" ? " on" : ""}`}
      onClick={toggle}
      disabled={busy}
      title="Get a phone alert when a new unit is added to this incident"
    >
      {label}
    </button>{error && <span className="prefs-warn" role="alert">{error}</span>}
    {asking && createPortal(
      <ConfirmDialog title="Turn alerts back on?" confirmLabel="Turn on and follow" busyLabel="Turning on…"
        onConfirm={async () => { await toggle(); setAsking(false); return null; }}
        onClose={() => setAsking(false)}>
        Alerts are off on this device. Following this incident turns them all back on, for the areas in
        your alert settings as well as this incident.
      </ConfirmDialog>, document.body)}</>
  );
}
