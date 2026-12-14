/**
 * One export at a time per person (company export, D-063): building the bundle reads the whole company and holds it in
 * memory, so a person who clicks the button twice (or opens two tabs) gets "an export is already running" instead of two
 * heavy reads. The guard lives in the memory of ONE server process: it does not coordinate several instances (a hosted
 * deployment with many instances needs a database or cache lock, a hosted-phase item) and it is lost on a restart, which is
 * harmless because a restart also ends the export it was guarding. It never blocks someone else's export.
 */
const running = new Set<string>();

/** Marks `userId` as exporting. Returns the function that releases it, or `null` when that person already has an export running. */
export function beginExport(userId: string): (() => void) | null {
  if (running.has(userId)) return null;
  running.add(userId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    running.delete(userId);
  };
}

/** For tests only. */
export function resetExportGuardForTests(): void {
  running.clear();
}
