export type RadarFrame = { stamp: string; observedAt: string };

export function distinctRadarFrames<T extends RadarFrame & { hash: string }>(frames: T[]): T[] {
  const byTime = new Map(frames.map(frame => [frame.stamp, frame]));
  const byImage = new Map([...byTime.values()].sort((a, b) => a.stamp.localeCompare(b.stamp)).map(frame => [frame.hash, frame]));
  return [...byImage.values()].sort((a, b) => a.stamp.localeCompare(b.stamp));
}

export function parseRadarFrames(html: string, radarId: string): RadarFrame[] {
  if (!/^IDR\d{3}$/.test(radarId)) throw new Error("Invalid radar product ID");
  const escapedId = radarId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`theImageNames\\[\\d+\\]\\s*=\\s*["']/radar/${escapedId}\\.T\\.(\\d{12})\\.png["']`, "g");
  const stamps = [...html.matchAll(pattern)].map(match => match[1]);
  const unique = [...new Set(stamps)].sort();
  return unique.map(stamp => ({
    stamp,
    observedAt: `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:00Z`,
  })).filter(frame => !Number.isNaN(Date.parse(frame.observedAt)));
}

/** Whether these digits (yyyymmddhhmm, or with ss) are a UTC time inside the window. */
export function stampInWindow(stamp: string, digits: 12 | 14, now: number, backMs: number, aheadMs = 0): boolean {
  if (stamp.length !== digits || !/^\d+$/.test(stamp)) return false;
  const time = Date.parse(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14) || "00"}Z`);
  return Number.isFinite(time) && time >= now - backMs && time <= now + aheadMs;
}
