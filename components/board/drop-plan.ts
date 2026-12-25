// Which rows move, and from how far up, when new jobs drop into the board.
// Kept apart from the hook that plays it so it can be tested without a browser.

export type RowBox = {
  key: string;
  /** Where the row sits once everything has settled, from the top of the list. */
  top: number;
  height: number;
};

/** Further down than this is somebody reading, and the rows under them stay put. */
const AT_TOP_PX = 4;

/** Jobs that have just started flashing as arrivals: `now` without `before`. */
export function justArrived(now: ReadonlySet<string>, before: ReadonlySet<string>): Set<string> {
  return new Set([...now].filter((key) => !before.has(key)));
}

/**
 * How far above its place each row starts, in pixels. Rows that don't move are
 * left out.
 *
 * New jobs all start from the same height above their places, so several at once
 * fall as a group and never through each other. A row already on the board starts
 * where it was: higher by however many new rows have gone in above it.
 */
export function dropPlan(
  rows: RowBox[],
  fresh: ReadonlySet<string>,
  view: { scrollTop: number; height: number },
): Map<string, number> {
  const plan = new Map<string, number>();
  if (view.scrollTop > AT_TOP_PX) return plan;

  // A late page can belong below the bottom of the screen. Nobody would see it land.
  const landing = rows.filter((row) => fresh.has(row.key) && row.top < view.height);
  if (landing.length === 0) return plan;
  const fall = Math.max(...landing.map((row) => row.top + row.height));

  const falling = new Set(landing.map((row) => row.key));
  let opened = 0;
  for (const row of rows) {
    if (falling.has(row.key)) {
      plan.set(row.key, fall);
      opened += row.height;
    } else if (opened > 0 && row.top - opened < view.height) {
      plan.set(row.key, opened);
    }
  }
  return plan;
}
