// Container health check: the process is up and serving. Deliberately no database access, so a
// database outage does not make the orchestrator restart the app (use /api/health/ready for that).
const port = process.env.PORT ?? '3000';
try {
  const response = await fetch(`http://127.0.0.1:${port}/api/health/live`, {
    signal: AbortSignal.timeout(4000),
  });
  process.exit(response.ok ? 0 : 1);
} catch {
  process.exit(1);
}
