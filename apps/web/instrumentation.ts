/**
 * Next.js start-up hook. Runs once per server process; the boot sequence (configuration check,
 * connector catalogue, setup code, jobs, shutdown) lives in `lib/server/boot.ts`.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const { boot } = await import('./lib/server/boot');
  await boot();
}
