import type { Incident } from "@/lib/types";

// The board's reads of /api/incidents. Each returns null on any failure, so
// callers can keep what they already have.

export type GetToken = () => string | null;

// How many rows to pull per request. The board loads the newest page first,
// then fetches older pages on scroll (see BoardTable.tsx).
export const PAGE_SIZE = 200;

// A search asks the server for matches across the whole table in one capped
// request rather than paging through them. Searching this board means "find that
// job from Tuesday", not "read every fire of the last year" — and one page needs
// no cursor, so it can't skip a row on a tied timestamp the way a paged search
// would. This is the API's own ceiling, and it counts matching rows rather than
// jobs; when it bites the server says so and the board passes that on.
const SEARCH_LIMIT = 500;

async function read(getToken: GetToken, params: Record<string, string>) {
  try {
    const token = getToken();
    const res = await fetch(`/api/incidents?${new URLSearchParams(params)}`, {
      cache: "no-store",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.incidents)
      ? { incidents: data.incidents as Incident[], capped: data.capped === true }
      : null;
  } catch {
    return null;
  }
}

/** The newest page, or the one older than `before`: the oldest row you have. */
export async function fetchPage(getToken: GetToken, before?: Incident): Promise<Incident[] | null> {
  const params: Record<string, string> = { limit: String(PAGE_SIZE) };
  if (before) {
    params.before = before.receivedAt;
    params.beforeId = before.id;
  }
  return (await read(getToken, params))?.incidents ?? null;
}

/** Whole jobs from anywhere in the table that match `q`. */
export function fetchSearch(getToken: GetToken, q: string) {
  return read(getToken, { limit: String(SEARCH_LIMIT), q });
}

/** Every row of one job. Empty (not null) when there is no such job. */
export async function fetchJob(getToken: GetToken, incidentNo: string): Promise<Incident[] | null> {
  return (await read(getToken, { incidentNo }))?.incidents ?? null;
}
