// Runs once when the server starts (Node runtime only): the 5-minute sweep that sends
// completions to Beta's CRM (lib/server/betaSync.ts), including the backlog the first time.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { syncToBeta } = await import("./lib/server/betaSync.ts");
  const run = () => { void syncToBeta().catch(() => undefined); };
  setTimeout(run, 30_000).unref?.();
  setInterval(run, 5 * 60_000).unref?.();
}
