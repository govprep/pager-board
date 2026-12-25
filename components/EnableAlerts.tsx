"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { pushSupported, ensureSubscribed, getAlertStatus, onAlertsChanged, repairAlerts } from "@/lib/push-client";
import { onAccessToken } from "@/lib/session-client";
import AlertPrefsModal, { type LgaOption } from "@/components/AlertPrefs";
import { useDialog } from "@/components/use-dialog";
import "@/components/alerts.css";

type State =
  | "loading"       // figuring out support/permission
  | "unsupported"   // browser can't do push at all
  | "needs-install" // iOS Safari tab — must Add to Home Screen first
  | "needs-update"  // installed on an iOS too old for web push
  | "prompt"        // ready, awaiting the user's tap
  | "subscribed"    // good to go
  | "denied"        // user blocked notifications
  | "error";        // should be on, and couldn't be repaired

type Help = "needs-install" | "needs-update" | "denied";

// iOS only allows push from an installed (home-screen) PWA, not a Safari tab.
function isIos(): boolean {
  // iPads ask for desktop sites by default and call themselves a Mac; no real
  // Mac has a touchscreen.
  return /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (/macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}
function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    // Safari-specific flag for home-screen apps.
    (window.navigator as unknown as { standalone?: boolean }).standalone === true
  );
}

// Set once we've shown a device the picker unprompted, so it's an offer and not
// a nag. Local to the device, like the subscription it's about.
const PICKER_OFFERED_KEY = "belterhub.alerts.picker-offered";

export default function EnableAlerts({ lgaOptions = [] }: { lgaOptions?: LgaOption[] }) {
  const [state, setState] = useState<State>("loading");
  const [showPrefs, setShowPrefs] = useState(false);
  const [help, setHelp] = useState<Help | null>(null);
  const enabling = useRef(false);

  // Work out where this device stands, repairing it on the way if its alerts
  // should be on. Runs on open, on every return to the app (which is also how
  // coming back from the phone's Settings is noticed), on reconnecting, and with
  // each new session, since a check made without a working one settles nothing.
  const check = useCallback(async (force = false): Promise<State> => {
    if (isIos() && !isStandalone()) return "needs-install";
    if (!pushSupported()) return isIos() ? "needs-update" : "unsupported";
    const health = await repairAlerts({ force });
    return ({ on: "subscribed", off: "prompt", blocked: "denied", broken: "error" } as const)[health];
  }, []);

  useEffect(() => {
    let active = true;
    const refresh = async (force = false) => {
      const next = await check(force);
      // A tap on Enable is mid-flight and will set its own outcome.
      if (!active || enabling.current) return;
      setState(next);
      if (next === "subscribed") {
        // After the repair, so a device that inherits the areas it picked on a
        // previous endpoint isn't asked to pick them again.
        await offerPicker(() => active);
      }
    };
    void refresh();
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    const onOnline = () => void refresh();
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === "push-subscription-changed") void refresh(true);
      // The board opens the job itself (PagerBoard); this only tells the service
      // worker which page is really here, so a tap that lands on the map or a
      // half-loaded page falls back to the deep link. See askBoardToOpen in sw.js.
      if (e.data?.type === "open-incident") e.ports[0]?.postMessage({ path: window.location.pathname });
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    navigator.serviceWorker?.addEventListener("message", onMessage);
    const offToken = onAccessToken(() => void refresh());
    // Turned on by following a job. Only the bell changes: the area picker
    // mustn't open over the card they are reading.
    const offChange = onAlertsChanged(async () => {
      const next = await check();
      if (active && !enabling.current) setState(next);
    });
    return () => {
      active = false;
      offToken();
      offChange();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      navigator.serviceWorker?.removeEventListener("message", onMessage);
    };
  }, [check]);

  // Devices enrolled before the area picker shipped are on "everything" by
  // default — a setting nobody chose and nobody can see. Open the picker for
  // them once, then leave them alone whatever they decide (including closing it,
  // hence the local flag: the server only records an actual save).
  async function offerPicker(isActive: () => boolean) {
    try {
      if (localStorage.getItem(PICKER_OFFERED_KEY)) return;
      const { chosen } = await getAlertStatus();
      if (chosen || !isActive()) return;
      localStorage.setItem(PICKER_OFFERED_KEY, "1");
      setShowPrefs(true);
    } catch {
      /* storage blocked or offline — the button still opens it by hand */
    }
  }

  async function enable() {
    if (enabling.current) return;
    enabling.current = true;
    try {
      const endpoint = await ensureSubscribed();
      if (endpoint) {
        setState("subscribed");
        // Straight into the picker: a device that just enabled alerts is about
        // to receive every incident in the state until it narrows.
        try { localStorage.setItem(PICKER_OFFERED_KEY, "1"); } catch { /* ignore */ }
        setShowPrefs(true);
        return;
      }
      // Null means permission wasn't given. Dismissing the prompt isn't an
      // error, so go back to offering.
      const denied = Notification.permission === "denied";
      setState(denied ? "denied" : "prompt");
      if (denied) setHelp("denied");
    } catch (err) {
      console.error("[push] enable failed:", err);
      setState("error");
    } finally {
      enabling.current = false;
    }
  }

  // Nothing useful to offer — stay out of the topbar.
  if (state === "loading" || state === "unsupported") return null;

  if (state === "needs-install" || state === "needs-update" || state === "denied") {
    return (
      <>
        <button className="alerts-hint alerts-help-btn" onClick={() => setHelp(state)}>
          {state === "denied" ? "🔕 Alerts blocked. How to fix" : "🔔 Get alerts on this device"}
        </button>
        {help && <AlertHelp kind={help} onClose={() => setHelp(null)} />}
      </>
    );
  }
  if (state === "subscribed") {
    return (
      <>
        <button
          className="alerts-on"
          title="Alerts are on. Open alert settings"
          onClick={() => setShowPrefs(true)}
        >
          {/* A phone header has no room for three worded buttons beside the
              logo, so each one carries an icon the narrow layout shows instead.
              The bell wears a dot while alerts are on — same glyph as the offer
              below it, so the dot is what says which state you're in. */}
          <Bell dot />
          <span className="btn-label">🔔 Alerts on</span>
        </button>
        {showPrefs && (
          <AlertPrefsModal
            lgaOptions={lgaOptions}
            onClose={() => setShowPrefs(false)}
            onTurnedOff={() => { setShowPrefs(false); setState("prompt"); }}
          />
        )}
      </>
    );
  }

  return (
    <button className={`alerts-btn${state === "error" ? " alerts-broken" : ""}`} onClick={enable}
      title={state === "error" ? "Alerts have stopped on this device. Tap to fix" : undefined}>
      <Bell />
      <span className="btn-label">
        🔔 {state === "error" ? "Fix alerts" : "Enable alerts"}
      </span>
    </button>
  );
}

// What to do about the states a web page can't fix for itself. A tooltip used to
// carry this, which no phone can show.
function AlertHelp({ kind, onClose }: { kind: Help; onClose: () => void }) {
  const dialogRef = useDialog(onClose);
  const ios = isIos();
  const installed = isStandalone();
  const title = kind === "denied" ? "Alerts are blocked" : "Get alerts on this device";
  return (
    <div className="modal-overlay prefs-overlay" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
        className="modal prefs-modal alerts-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-inc">{title}</span>
          <button className="modal-close alerts-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="modal-body alerts-help">
          {kind === "needs-install" && (
            <>
              <p>iPhones and iPads only allow alerts from an app on the Home Screen.</p>
              <ol>
                <li>Tap <strong>Share</strong> (the square with an arrow pointing up).</li>
                <li>Choose <strong>Add to Home Screen</strong>, then <strong>Add</strong>.</li>
                <li>Open BelterHub from its new icon and enter your access code again.</li>
                <li>Tap the bell and allow notifications.</li>
              </ol>
              <p className="alerts-muted">Needs iOS 16.4 or later.</p>
            </>
          )}
          {kind === "needs-update" && (
            <p>
              This version of iOS can’t receive alerts. Update to iOS 16.4 or later in
              Settings → General → Software Update, then open BelterHub again.
            </p>
          )}
          {kind === "denied" && (
            <>
              <p>Notifications are switched off for BelterHub, and only you can switch them back on.</p>
              <ol>
                {ios ? (
                  <>
                    <li>Open the <strong>Settings</strong> app, then <strong>Notifications</strong>.</li>
                    <li>Choose <strong>BelterHub</strong> and turn on <strong>Allow Notifications</strong>.</li>
                  </>
                ) : installed ? (
                  <>
                    <li>Open your device’s settings for the <strong>BelterHub</strong> app (on Android, hold its icon and tap <strong>App info</strong>).</li>
                    <li>Open <strong>Notifications</strong> and allow them.</li>
                  </>
                ) : (
                  <>
                    <li>Tap or click the icon at the left of the address bar.</li>
                    <li>Open <strong>Permissions</strong> or <strong>Site settings</strong> and set <strong>Notifications</strong> to <strong>Allow</strong>.</li>
                  </>
                )}
                <li>Come back here. Alerts pick up from where they were.</li>
              </ol>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// The topbar's icon for this control, shown in place of the words once the
// header is narrow enough that the words don't fit (see .btn-icon).
function Bell({ dot = false }: { dot?: boolean }) {
  return (
    <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
      {dot && <circle cx="18" cy="5" r="3" fill="currentColor" stroke="none" />}
    </svg>
  );
}
