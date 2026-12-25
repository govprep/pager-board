// How BOM's fuel names read beside a Fire Behaviour Index.

// BOM's model names are identifiers as much as labels, so some arrive with an
// underscore in them ("Non_combustible", "Spinifex_woodland"). Stored verbatim;
// tidied here, at the point of display.
function prettyModel(model: string | null): string {
  return (model ?? "").replace(/_/g, " ");
}

/** " (Forest)", or nothing when the row predates the fuel names. */
export function fuelSuffix(model: string | null): string {
  return model ? ` (${prettyModel(model)})` : "";
}

/**
 * What a rating is a rating of: "Forest — Swamp forests".
 *
 * BOM names each fuel twice, once as the fire behaviour model and once as the
 * vegetation it stands for, and the two are sometimes the same word ("Grassland"
 * / "Grasslands Pastures and Crops" is close enough to read as a stutter), so a
 * pair that only repeats itself collapses to one. Empty for rows stamped before
 * these were captured, which the callers render as nothing rather than a dash.
 *
 * Real examples, as they end up beside the number in the modal:
 *   17 — Forest (Shrub grass dry sclerophyll forests)
 *    1 — Grasslands Pastures and Crops
 *   11 — Non combustible (Urban Built up)
 */
export function fuelLabel(model: string | null, name: string | null): string {
  const m = prettyModel(model);
  if (!m) return name ?? "";
  if (!name) return m;
  const a = m.toLowerCase();
  const b = name.toLowerCase();
  if (b.startsWith(a) || a.startsWith(b)) return name;
  // Parenthesised, not dashed: the caller already joins this on with a dash.
  return `${m} (${name})`;
}
