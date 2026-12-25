import type { Incident } from "@/lib/types";
import { jobKey, mergeEntries, type Entry } from "@/lib/entries";
import { searchText } from "@/lib/query";

// Searching the board by job.
//
// A stored row is one {incident, unit}, so filtering *rows* and then merging what
// is left shows a job with only the units that happened to match: search for a
// brigade and everyone it was turned out with disappears. So rows are merged
// first, and a job stays or goes whole.

export type IndexedJob = { entry: Entry; text: string };

/** Merge rows into jobs, each with everything a search may find it by. */
export function indexJobs(rows: Incident[]): IndexedJob[] {
  const rowText = new Map<string, string[]>();
  for (const i of rows) {
    const text = searchText(`${i.incidentNo} ${i.type} ${i.unit} ${i.location} ${i.raw}`);
    const held = rowText.get(jobKey(i));
    if (held) held.push(text);
    else rowText.set(jobKey(i), [text]);
  }
  return mergeEntries(rows).map((entry) => {
    const { key, inc, units } = entry;
    // What the job says once merged, on top of what each row said: the type and
    // address drawn can come from different rows than the unit beside them.
    const shown = searchText(`${inc.incidentNo} ${inc.type} ${units.map((u) => u.name).join(" ")} ${inc.location}`);
    // A term never contains a newline, so it can't match across two rows.
    return { entry, text: [shown, ...(rowText.get(key) ?? [])].join("\n") };
  });
}

export function filterJobs(jobs: IndexedJob[], search: string): Entry[] {
  const term = searchText(search);
  return jobs.filter((job) => job.text.includes(term)).map((job) => job.entry);
}

/** Does this one row satisfy the search? */
export function rowMatches(inc: Incident, search: string): boolean {
  return filterJobs(indexJobs([inc]), search).length > 0;
}

/** Is this unit what the search was for? Decides which badge is highlighted. */
export function unitMatches(name: string, search: string): boolean {
  const term = searchText(search);
  return term !== "" && searchText(name).includes(term);
}
