"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import Link from "next/link";
import logo from "@/public/logo.jpg";
import { clearBrowserAuth, getBrowserClient } from "@/lib/supabase-browser";
import { setAccessToken, setSessionInfo, useSessionInfo } from "@/lib/session-client";
import {
  COOKIES_BLOCKED, enrol, finishUpgrade, openSessionChannel, signOutDevice, startSession,
} from "@/lib/access-client";
import ConfirmDialog from "@/components/admin/ConfirmDialog";
import SavedBoard from "@/components/board/SavedBoard";
import { allowSavedBoard, forgetSavedBoard } from "@/components/board/saved-board";

const REFRESH_MS = 45 * 60 * 1000;
const RETRY_MS = 10 * 1000;

function LoadingScreen() {
  return <div className="auth-screen" role="status"><p className="auth-sub">Loading your board…</p></div>;
}

const PagerBoard = dynamic(() => import("@/components/PagerBoard"), { loading: LoadingScreen });
const RawFeed = dynamic(() => import("@/components/RawFeed"), { loading: LoadingScreen });
const AdminPanel = dynamic(() => import("@/components/admin/AdminPanel"), { loading: LoadingScreen });
// ssr: false, unlike the others — Mapbox GL reaches for `window` as it loads,
// so the map may only ever be built in the browser.
const LiveMap = dynamic(() => import("@/components/LiveMap"), { ssr: false, loading: LoadingScreen });
type Phase = "checking" | "need-code" | "revoked" | "authed";

/** Turn this device's alerts off, as far as that's possible from here. */
async function disableAlerts(): Promise<void> {
  const push = (await import("@/lib/push-client")) as unknown as { disableAlerts?: () => Promise<void> };
  await push.disableAlerts?.();
}

function NotAdmin() {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        <h1 className="auth-title">Admins only</h1>
        <p className="auth-sub">This device can&apos;t manage people.</p>
        <Link className="auth-link" href="/">Back to the board</Link>
      </div>
    </div>
  );
}

export default function AccessGate({
  view = "board",
  demo = false,
}: {
  view?: "board" | "raw" | "map" | "admin";
  demo?: boolean;
}) {
  const [phase, setPhaseState] = useState<Phase>("checking");
  // The same value for the session loop, which outlives the render it began in.
  const phaseRef = useRef<Phase>("checking");
  // Bumped to throw the current session loop away and ask the server afresh.
  const [epoch, setEpoch] = useState(0);
  const [codeInput, setCodeInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const { isAdmin } = useSessionInfo();
  const accessRef = useRef<string | null>(null);
  const submittingRef = useRef(false);
  // A code from the link that opened the page, kept until it has been used.
  const linkCode = useRef<string | null>(null);
  // Effect replay in StrictMode must await the same enrolment, not use another slot.
  const linkEnrolment = useRef<Promise<string | null> | null>(null);
  const justEnrolled = useRef(false);
  const channel = useRef<ReturnType<typeof openSessionChannel> | null>(null);

  function setPhase(next: Phase) {
    phaseRef.current = next;
    setPhaseState(next);
  }
  function restart() {
    setPhase("checking");
    setEpoch((n) => n + 1);
  }

  useEffect(() => {
    const opened = openSessionChannel((event) => {
      // A board that's already up has nothing to gain from another tab enrolling.
      if (event === "signed-out" || phaseRef.current !== "authed") restart();
    });
    channel.current = opened;
    return () => { channel.current = null; opened.close(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiresAt = 0;
    const controller = new AbortController();

    // Take the code out of the address bar before anything else can read it.
    const url = new URL(window.location.href);
    const fromLink = url.searchParams.get("code") ?? url.searchParams.get("invite");
    if (fromLink !== null) {
      linkCode.current = fromLink.trim() || null;
      url.searchParams.delete("code");
      url.searchParams.delete("invite");
      window.history.replaceState(window.history.state, "", url.toString());
    }

    function clearAccess() {
      accessRef.current = null;
      setAccessToken(null);
      setSessionInfo(null);
      void clearBrowserAuth().catch(() => console.error("Unable to clear Realtime authentication"));
    }

    async function keepFresh() {
      if (cancelled || inFlight) return;
      clearTimeout(timer);
      inFlight = true;
      let delay: number | null = RETRY_MS;
      try {
        let session = await startSession(controller.signal);
        if (cancelled) return;
        // The link's code is only spent once the server says this browser has no
        // working session: we can't see the cookie, so we have to ask.
        if ((session.status === "none" || session.status === "revoked") && linkCode.current) {
          linkEnrolment.current ??= enrol(linkCode.current);
          const problem = await linkEnrolment.current;
          if (cancelled) return;
          const code = linkCode.current;
          linkCode.current = null;
          linkEnrolment.current = null;
          if (problem) {
            delay = null;
            clearAccess();
            forgetSavedBoard();
            setCodeInput(code);
            setError(problem);
            setPhase("need-code");
            return;
          }
          justEnrolled.current = true;
          channel.current?.announce("signed-in");
          session = await startSession(controller.signal);
          if (cancelled) return;
        }
        if (session.status === "none" || session.status === "revoked") {
          delay = null; // nothing to retry until there's a new code
          clearAccess();
          forgetSavedBoard();
          if (justEnrolled.current && session.status === "none") setError(COOKIES_BLOCKED);
          // Clears a "can't connect" from while we were trying, but not a message
          // the code form is already showing.
          else if (phaseRef.current === "checking") setError(null);
          justEnrolled.current = false;
          setPhase(session.status === "none" ? "need-code" : "revoked");
          return;
        }
        if (session.status === "unavailable") throw new Error("Session unavailable");
        justEnrolled.current = false;
        linkCode.current = null; // already signed in, so the link has nothing to add
        await getBrowserClient().realtime.setAuth(session.accessToken);
        if (cancelled) return;
        accessRef.current = session.accessToken;
        setAccessToken(session.accessToken);
        setSessionInfo({ label: session.label, isAdmin: session.isAdmin });
        allowSavedBoard();
        // Refresh at 45 minutes; stop rendering authenticated content on expiry.
        expiresAt = Date.now() + 59 * 60 * 1000;
        setError(null);
        setPhase("authed");
        delay = REFRESH_MS;
        // In the background: until it succeeds, the stored token goes on working.
        void finishUpgrade(session.storedToken);
      } catch {
        if (cancelled || Date.now() < expiresAt) return;
        clearAccess();
        // Someone already at the code form keeps it, with whatever they've typed;
        // it's only the board that has to come down.
        if (phaseRef.current === "authed" || phaseRef.current === "checking") {
          setError("Unable to connect. Retrying shortly…");
          setPhase("checking");
        }
      } finally {
        inFlight = false;
        if (!cancelled && delay !== null) timer = setTimeout(() => void keepFresh(), delay);
      }
    }
    // Also how a code screen notices that another tab enrolled, or that an admin
    // turned access back on.
    function refreshOnReturn() {
      if (document.visibilityState === "visible" && !submittingRef.current) void keepFresh();
    }
    document.addEventListener("visibilitychange", refreshOnReturn);
    window.addEventListener("online", refreshOnReturn);
    void keepFresh();
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
      clearAccess();
      document.removeEventListener("visibilitychange", refreshOnReturn);
      window.removeEventListener("online", refreshOnReturn);
    };
  }, [epoch]);

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    const code = codeInput.trim();
    if (!code || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    const problem = await enrol(code);
    submittingRef.current = false;
    setSubmitting(false);
    if (problem) {
      setError(problem);
      return;
    }
    setCodeInput("");
    justEnrolled.current = true;
    channel.current?.announce("signed-in");
    restart();
  }

  async function signOut(): Promise<string | null> {
    if (!(await signOutDevice(disableAlerts))) {
      return "Couldn't sign out, so this device is still signed in. Alerts may already be off. Check your connection and try again.";
    }
    forgetSavedBoard();
    channel.current?.announce("signed-out");
    setConfirmingSignOut(false);
    setError(null);
    restart(); // the server's answer, not our assumption, brings up the code screen
    return null;
  }

  if (phase === "checking") {
    const waiting = (
      <div className="auth-screen" role="status" aria-live="polite">
        <div className="auth-card">
          <p className="auth-title">Connecting to BelterHub</p>
          <p className="auth-sub">{error ?? "Checking this device's access…"}</p>
        </div>
      </div>
    );
    // No answer yet is not a "no": with no connection, show the last board, marked.
    return view === "board" ? <SavedBoard failed={error !== null}>{waiting}</SavedBoard> : waiting;
  }
  if (phase === "authed") {
    if (view === "raw") return <RawFeed getToken={() => accessRef.current} />;
    if (view === "map") return <LiveMap getToken={() => accessRef.current} demo={demo} />;
    if (view === "admin") return isAdmin ? <AdminPanel /> : <NotAdmin />;
    return (
      <>
        <PagerBoard getToken={() => accessRef.current} onSignOut={() => setConfirmingSignOut(true)} />
        {confirmingSignOut && (
          <ConfirmDialog title="Sign out of this device?" confirmLabel="Sign out" busyLabel="Signing out…" danger
            busyNote="Turning off alerts, then signing out. This can take a few seconds."
            onConfirm={signOut} onClose={() => setConfirmingSignOut(false)}>
            You&apos;ll need your access code to get back in, and alerts on this device will stop.
          </ConfirmDialog>
        )}
      </>
    );
  }

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <Image className="auth-logo" src={logo} alt="BelterHub" priority sizes="100px" />
        <form onSubmit={submitCode} aria-busy={submitting}>
          <h1 className="auth-title">{phase === "revoked" ? "Access removed" : "Enter your code"}</h1>
          <p className="auth-sub" id="access-help">
            {phase === "revoked"
              ? "This device's access was turned off. Enter a new code from an admin to get back in."
              : "BelterHub is members-only. Enter the access code an admin gave you. On a phone, add to your home screen first, then enter it here."}
          </p>
          <input
            className="auth-input auth-code"
            type="text"
            inputMode="text"
            autoComplete="one-time-code"
            autoCapitalize="characters"
            autoFocus
            aria-label="Access code"
            aria-describedby={error ? "access-help access-error" : "access-help"}
            aria-invalid={!!error}
            required
            maxLength={256}
            disabled={submitting}
            placeholder="CODE"
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
          />
          {error && <p className="auth-error" id="access-error" role="alert">{error}</p>}
          <button className="auth-btn" type="submit" disabled={submitting || !codeInput.trim()}>
            {submitting ? "Checking…" : "Enter"}
          </button>
        </form>
      </div>
    </div>
  );
}
