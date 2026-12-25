import type { CSSProperties, ReactNode } from "react";
import { alertNames, sydneyDay, type AlertKind } from "@/lib/console/display";
import type { DistrictRating } from "@/lib/console/ratings";
import type { Feed, FireWeatherRating } from "@/lib/console/types";

// Small pieces the four console screens share.

/** A time in Sydney, with its date when that isn't today. */
export function stamp(value: string | null | undefined, now: number): string {
  const time = Date.parse(value ?? "");
  if (!Number.isFinite(time)) return "—";
  const date = sydneyDay(time) !== sydneyDay(now) ? { day: "numeric", month: "short" } as const : {};
  return new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", ...date, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(time);
}

/** How old a feed is, and whether to believe it. */
export function FeedStatus({ feed, now, prefix }: { feed: Feed<unknown>; now: number; prefix: string }) {
  return (
    <span className={`feed-status ${feed.status}`}>
      {feed.status === "live" ? `${prefix} ${stamp(feed.updatedAt, now)}`
        : feed.status === "stale" ? `Stale · ${stamp(feed.updatedAt, now)}` : "Unavailable"}
    </span>
  );
}

/** The national fire danger colours; the class carries them (app/styles/console.css). */
export const fdrClass = (rating: FireWeatherRating | null | undefined) =>
  `fdr fdr-${rating ? rating.toLowerCase().replace(/\s+/g, "-") : "unavailable"}`;

export function RatingPair({ today, tomorrow }: { today: DistrictRating | null; tomorrow: DistrictRating | null }) {
  return (
    <div className="rating-pair">
      {([["Today", today], ["Tomorrow", tomorrow]] as const).map(([label, item]) => (
        <div key={label} className={fdrClass(item?.rating)}>
          <span>{label}{item?.stale ? " · Stale" : ""}</span>
          <strong>{item?.rating ?? "Unavailable"}</strong>
        </div>
      ))}
    </div>
  );
}

/** Total fire ban. Says nothing at all when nobody has told us either way. */
export function BanBadge({ today, tomorrow, stale }: { today?: boolean; tomorrow?: boolean; stale?: boolean }) {
  if (today === undefined || tomorrow === undefined) return null;
  const when = today && tomorrow ? "today and tomorrow" : today ? "today" : "tomorrow";
  return (
    <span className={today || tomorrow ? "ban on" : "ban"}>
      {today || tomorrow ? `Total fire ban ${when}` : "No total fire ban"}{stale ? " · Stale" : ""}
    </span>
  );
}

/** The Australian Warning System's triangles; a white diamond where there is no level. */
export function AlertIcon({ kind }: { kind: AlertKind }) {
  return (
    <svg className={`alert-icon ${kind}`} viewBox="0 0 64 64" role="img" aria-label={alertNames[kind]}>
      {kind === "other"
        ? <path d="M32 3 61 32 32 61 3 32Z" fill="#fff" />
        : <path d="M32 5 61 59H3Z" fill="currentColor" strokeLinejoin="round" />}
      <path
        d="M33 29c0 4-2 6-5 9-1-2-1-4-1-6-3 4-5 7-5 11 0 4 3 7 7 8 0-3 1-6 3-8 2 2 3 5 3 8 4-1 7-4 7-9 0-3-1-6-4-9 0 2-1 3-2 4-2-2-3-5-3-8Z"
        fill="#111" transform={`translate(0 ${kind === "other" ? -8 : 0})`}
      />
    </svg>
  );
}

/**
 * Two rows at a time, moved along by the rotation so all of them have been shown
 * before it goes on. Paused, or on a phone, it is a list to scroll by hand.
 */
export function RollingList({ position, rolling, children }: { position: number; rolling: boolean; children: ReactNode }) {
  return (
    <div className={`rolling${rolling ? " auto" : ""}`} tabIndex={rolling ? undefined : 0}>
      <div className="rolling-track" style={{ "--row": position } as CSSProperties}>{children}</div>
    </div>
  );
}

/** Why there are no incidents to show, which is only sometimes good news. */
export function NoIncidents({ feed }: { feed: Feed<unknown> }) {
  return (
    <p className="console-empty">
      {feed.status === "live" ? "No current incidents" : feed.status === "stale" ? "No incidents in the last feed received" : "Incidents unavailable"}
    </p>
  );
}
