import { migrate } from "@/lib/db";
import { auth } from "../../../../../auth";
import { systemsSnapshot } from "@/lib/systemCheck";

export const maxDuration = 60;

/**
 * The system check for Directions: security threats and maintenance across
 * every GitHub repo Kye owns. Kye-only (middleware enforces it too). Cached
 * 30 min; ?fresh=1 re-sweeps.
 */
export async function GET(request: Request) {
  await migrate();
  const session = await auth();
  if ((session?.user?.name ?? "").toLowerCase() !== "kye") {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }
  const fresh = new URL(request.url).searchParams.get("fresh") === "1";
  return Response.json(await systemsSnapshot({ fresh }));
}
