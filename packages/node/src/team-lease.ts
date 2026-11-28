/*
 * An agent's VM leased for its task (server.ts prepareTeam), its previous run stopped first where the VM was running: a
 * controller crash can leave the old harness running, so that exact process is stopped before its lease is replaced or
 * any new writer is let into the VM.
 */

/** Whether a node refused the field `stopFirst`: a node of an older release, before it did anything. */
const refusedStopFirst = (error: unknown): boolean =>
  (error as { status?: unknown } | null)?.status === 400 && /stopFirst/.test(String((error as Error | null)?.message ?? ""));

/**
 * The lease asked for (`prepare`), the previous run stopped first where the VM was `running`. Where the VM's node knows
 * `stopFirst` it is one call, and one command there: the stop, then the lease only once the stop succeeded, so a stop
 * that fails writes no lease, and the call fails. A node of an older release refuses that field before doing anything:
 * then the stop is asked first (`stop`), as before, and the lease after it alone. Any other failure is the call's, and
 * nothing more is asked.
 */
export async function stoppedThenLeased(running: boolean, prepare: (stopFirst: boolean) => Promise<unknown>, stop: () => Promise<void>): Promise<void> {
  if (!running) {
    await prepare(false);
    return;
  }
  try {
    await prepare(true);
  } catch (error) {
    if (!refusedStopFirst(error)) throw error;
    await stop();
    await prepare(false);
  }
}
