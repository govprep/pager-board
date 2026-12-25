// A node:test reporter that fails the run if any test was skipped, marked todo,
// or if nothing ran at all. Node itself calls all three a success.

export default async function* noneSkipped(source) {
  let ran = 0;
  let problems = 0;
  for await (const { type, data } of source) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const skipped = data.skip !== undefined || data.todo !== undefined;
    if (type === "test:pass" && !skipped) {
      ran++;
      continue;
    }
    problems++;
    yield `${skipped ? "SKIPPED" : "FAILED"}  ${data.name}\n`;
    if (!skipped) yield `${data.details?.error?.stack ?? data.details?.error}\n`;
  }
  yield `${ran} ran, ${problems} failed or skipped\n`;
  if (problems || !ran) process.exitCode = 1;
}
