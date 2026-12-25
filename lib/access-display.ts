// How the admin page describes people and devices. Pure, so it can be tested.

export interface AdminDevice {
  id: string;
  userAgent: string | null;
  claimedAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  isAdmin: boolean;
  alerts: boolean;
}
export interface AdminMember {
  id: string;
  label: string;
  code: string | null;
  link: string | null;
  maxDevices: number;
  createdAt: string;
  revokedAt: string | null;
  devices: AdminDevice[];
}

/** "iPhone · Safari": enough for someone to recognise their own device. */
export function deviceName(userAgent: string | null): string {
  const ua = userAgent ?? "";
  const kind = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad"
    : /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android phone" : "Android tablet")
    : /Windows/.test(ua) ? "Windows PC" : /Macintosh/.test(ua) ? "Mac or iPad"
    : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux" : "";
  // Order matters: every one of these also claims to be the ones after it.
  const browser = /Edg/.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet"
    : /Firefox|FxiOS/.test(ua) ? "Firefox" : /Chrome|CriOS/.test(ua) ? "Chrome"
    : /Safari/.test(ua) ? "Safari" : "";
  return [kind, browser].filter(Boolean).join(" · ") || "Unknown device";
}

export function timeAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return "never";
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  const days = Math.floor(minutes / (24 * 60));
  if (days < 14) return days === 1 ? "yesterday" : `${days} days ago`;
  return new Date(iso).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
}

const exactly = (iso: string | null) => iso === null ? "never" : new Date(iso).toLocaleString("en-AU",
  { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });

/**
 * When a device was last seen and when it joined. Two phones of the same kind that
 * would read alike get exact times instead, as nothing else tells them apart.
 */
export function deviceTimes(d: AdminDevice, siblings: AdminDevice[], now = Date.now()): { seen: string; joined: string } {
  const about = (x: AdminDevice) => ({ seen: timeAgo(x.lastSeenAt, now), joined: timeAgo(x.claimedAt, now) });
  const mine = about(d);
  const alike = siblings.some((other) => {
    const theirs = about(other);
    return other.id !== d.id && deviceName(other.userAgent) === deviceName(d.userAgent) &&
      theirs.seen === mine.seen && theirs.joined === mine.joined;
  });
  return alike ? { seen: exactly(d.lastSeenAt), joined: exactly(d.claimedAt) } : mine;
}

export const activeDevices = (m: AdminMember) => m.devices.filter((d) => !d.revokedAt);

/** The latest any of their devices, signed out or not, was seen. */
export function lastSeen(m: AdminMember): string | null {
  return m.devices.reduce<string | null>((latest, { lastSeenAt: at }) =>
    at && (!latest || Date.parse(at) > Date.parse(latest)) ? at : latest, null);
}

export function searchMembers(members: AdminMember[], query: string): AdminMember[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return members;
  return members.filter((m) => {
    const text = [m.label, m.code, ...activeDevices(m).map((d) => deviceName(d.userAgent))].join(" ").toLowerCase();
    return terms.every((t) => text.includes(t));
  });
}
