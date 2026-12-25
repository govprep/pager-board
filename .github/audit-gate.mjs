// Fails on any high or critical npm advisory that isn't listed below.
//
//   npm audit --json | node .github/audit-gate.mjs
//
// `npm audit --audit-level=high` alone can't be used: it has no way to accept
// one advisory, so a single unfixable entry turns the job red for good and the
// next real one goes unnoticed. Entries are per advisory, not per package, so
// a new hole in the same package still fails.

const WHY_DOMUTILS =
  "telegram → htmlparser2 → domutils. telegram uses htmlparser2 only for its HTML message formatter, " +
  "which the feeder never calls, and that formatter uses no domutils function. Fixed only in domutils 4 " +
  "(ESM only, two majors on), which telegram doesn't support.";

const ACCEPTED = {
  "GHSA-42h4-gpjh-8xhf": WHY_DOMUTILS,
  "GHSA-67qx-9g9r-35qr": WHY_DOMUTILS,
};

let text = "";
for await (const chunk of process.stdin) text += chunk;
const report = JSON.parse(text);
// A registry failure prints an error object instead of a report. That is not a pass.
if (!report.vulnerabilities) {
  console.error("npm audit returned no report:", JSON.stringify(report.error ?? report));
  process.exit(2);
}

const found = new Map();
for (const { name, via } of Object.values(report.vulnerabilities)) {
  for (const advisory of via) {
    if (typeof advisory === "string") continue; // Inherited from a package listed in its own right.
    found.set(advisory.url.split("/").pop(), { name, severity: advisory.severity, title: advisory.title });
  }
}

let failed = false;
for (const [id, { name, severity, title }] of found) {
  const serious = severity === "high" || severity === "critical";
  const accepted = id in ACCEPTED;
  if (serious && !accepted) failed = true;
  console.log(`${serious && !accepted ? "FAIL" : accepted ? "accepted" : "note"}  ${severity}  ${name}  ${id}  ${title}`);
}
for (const id of Object.keys(ACCEPTED)) {
  if (!found.has(id)) console.log(`stale     ${id} is no longer reported: remove it from .github/audit-gate.mjs`);
}
process.exitCode = failed ? 1 : 0;
