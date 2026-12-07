import { migrate } from "@/lib/db";
import { syncAllClients } from "@/lib/metricSync";
import { cronSystemCheck } from "@/lib/systemCheck";

export const maxDuration = 60;

/**
 * Refreshes live service metrics (uptime pings, Search Console, Vercel
 * analytics) for every client with a source configured, and re-runs the
 * GitHub system check every 6 hours (alerting Kye to new serious threats).
 * Vercel Cron hits this daily as a backstop; the GitHub Actions workflow
 * ticks it hourly. Guarded by CRON_SECRET, same as publish-due.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  await migrate();
  const [results, systems] = await Promise.all([
    syncAllClients(),
    cronSystemCheck().catch((err) => ({ ran: false, new_alerts: 0, error: err instanceof Error ? err.message : "failed" })),
  ]);
  return Response.json({ clients: Object.keys(results).length, results, systems });
}
