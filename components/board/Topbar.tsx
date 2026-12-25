"use client";

import { useEffect, useRef, type RefObject } from "react";
import Link from "next/link";
import Logo from "@/components/Logo";
import EnableAlerts from "@/components/EnableAlerts";
import Clock from "@/components/Clock";
import LiveDot, { type LiveState } from "@/components/LiveDot";
import HeaderMenu from "./HeaderMenu";

export type TopbarProps = {
  search: string;
  onSearch: (search: string) => void;
  /** Areas offered by the alert-preferences picker. */
  lgaOptions: { name: string; count: number }[];
  live: LiveState;
  onSignOut: () => void;
  /** Shows the Admin link. Convenience only: /admin checks for itself. */
  isAdmin?: boolean;
  /** Holds the alert control, so the board can open its settings. */
  alertsRef: RefObject<HTMLDivElement | null>;
};

/** The wall display. In the header where there's room, in the menu on a phone:
 *  both are rendered, and app/styles/header.css shows one. */
function ConsoleLink({ className }: { className: string }) {
  return (
    <Link className={`raw-btn ${className}`} href="/console" title="Fire danger, RFS incidents and weather for the station's screen">
      <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="12" rx="1.5" /><path d="M8 20h8M12 16v4" />
      </svg>
      <span className="btn-label">Console</span>
    </Link>
  );
}

export default function Topbar({ search, onSearch, lgaOptions, live, onSignOut, isAdmin = false, alertsRef }: TopbarProps) {
  const topbarRef = useRef<HTMLElement | null>(null);

  // The incident card sits below the topbar, and the topbar has no single height
  // to hard-code: it wraps to a second row on a phone, and grows again by the
  // status-bar inset once the PWA is installed. Measured and published as a
  // custom property so the overlay and the modal's max-height track it (see
  // app/styles/dialog.css) instead of assuming the desktop 50px.
  useEffect(() => {
    const el = topbarRef.current;
    if (!el) return;
    const publish = () => {
      document.documentElement.style.setProperty(
        "--topbar-h",
        `${Math.round(el.getBoundingClientRect().height)}px`,
      );
    };
    publish();
    const obs = new ResizeObserver(publish);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  return (
    <header className="topbar" ref={topbarRef}>
      <div className="brand">
        <Logo />
      </div>

      <div className="topbar-spacer" />

      <label className="search">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" />
        </svg>
        <input
          aria-label="Search every incident"
          value={search}
          onChange={e => onSearch(e.target.value)}
          placeholder="Search every incident…"
          enterKeyHint="search"
        />
        {search && (
          <button className="search-clear" onClick={() => onSearch("")} aria-label="Clear search">×</button>
        )}
      </label>

      <Link
        className="raw-btn"
        href="/map"
        title="Every job of the last few hours, on a map"
      >
        {/* Icon for the phone, words for the pointer. The label isn't dropped
            when the icon takes over — it's clipped, so it stays the button's
            accessible name. */}
        <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0" />
          <circle cx="12" cy="10" r="2.5" />
        </svg>
        <span className="btn-label">Map</span>
      </Link>

      <ConsoleLink className="console-inline" />

      {isAdmin && (
        <Link className="raw-btn" href="/admin" title="Members, devices and system health">
          <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.5 7-10V6z" />
          </svg>
          <span className="btn-label">Admin</span>
        </Link>
      )}

      {/* Must stay mounted in every layout and state. It also answers the service
          worker's check that a board is open when a notification is tapped;
          without an answer the tap falls back to reloading the page. */}
      <div className="alerts-slot" ref={alertsRef}>
        <EnableAlerts lgaOptions={lgaOptions} />
      </div>

      <HeaderMenu>
        <ConsoleLink className="console-in-menu" />
        <Link
          className="raw-btn"
          href="/raw"
          title="Every pager line as it came over the air — including what the board filters out"
        >
          <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="4 7 8 12 4 17" /><line x1="12" y1="17" x2="20" y2="17" />
          </svg>
          <span className="btn-label">Raw feed</span>
        </Link>

        <button
          className="signout-btn"
          title="Forget this device — you'll need your access code again"
          onClick={onSignOut}
        >
          <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M18.36 6.64a9 9 0 1 1-12.72 0" /><line x1="12" y1="2" x2="12" y2="12" />
          </svg>
          <span className="btn-label">Sign out</span>
        </button>
      </HeaderMenu>

      {/* Where the phone header breaks. A wrapped flex row breaks on width
          alone — `order` sorts items but never starts a new line — so without
          a full-width item here the controls above spilled into the search's
          row and pushed the clock onto a row of its own. */}
      <div className="topbar-break" aria-hidden="true" />

      <LiveDot state={live} />
      <Clock />
    </header>
  );
}
