import { sql } from "./db";
import { sendPush } from "./push";
import { sendEmail } from "./email";

/**
 * System check: a security + maintenance sweep of every GitHub repository
 * Kye owns, for the Directions advisor.
 *
 * Needs GITHUB_TOKEN — a fine-grained personal access token with access to
 * "All repositories" and these read-only repository permissions: Metadata,
 * Administration (to see whether Dependabot is switched on), Dependabot
 * alerts, Secret scanning alerts, Code scanning alerts, Actions and Pull
 * requests. GITHUB_OWNER optionally limits the sweep to one user/org;
 * otherwise it covers every repo the token's user owns.
 *
 * Threats  = open Dependabot (vulnerable dependency), secret-scanning and
 *            code-scanning alerts.
 * Upkeep   = things that let threats in later: Dependabot alerts or security
 *            updates switched off, a failing default-branch build, stale
 *            Dependabot PRs, repos untouched for months.
 */

const API = "https://api.github.com";
const CACHE_KEY = "directions_systems_cache";
const NOTIFIED_KEY = "directions_systems_notified";
const CACHE_TTL_MS = 30 * 60 * 1000; // page views reuse the sweep for 30 min
const CRON_TTL_MS = 6 * 60 * 60 * 1000; // the hourly cron re-sweeps every 6 h
const STALE_DAYS = 180;
const CONCURRENCY = 6;

export type Severity = "critical" | "high" | "medium" | "low";
export type FindingKind = "threat" | "upkeep";

export interface Finding {
  repo: string;
  kind: FindingKind;
  severity: Severity;
  title: string;
  detail?: string;
  url?: string;
}

export interface RepoHealth {
  name: string;
  url: string;
  private: boolean;
  archived: boolean;
  pushed_at: string | null;
  status: "ok" | "upkeep" | "threat";
  dependabot: { critical: number; high: number; medium: number; low: number } | null; // null = alerts unavailable
  secret_alerts: number | null;
  code_alerts: number | null;
  ci: "success" | "failure" | "none" | "unknown";
  dependabot_prs: number;
}

export interface SystemsSnapshot {
  configured: boolean;
  error?: string;
  checked_at?: string;
  owner?: string;
  totals?: {
    repos: number;
    threats: number; // findings of kind threat
    upkeep: number; // findings of kind upkeep
    critical: number;
    high: number;
  };
  repos?: RepoHealth[];
  findings?: Finding[];
}

type Json = Record<string, unknown>;

class GitHubError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function gh<T = Json>(path: string, token: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "kwi-one-system-check",
    },
    cache: "no-store",
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new GitHubError(res.status, body?.message ?? `GitHub ${res.status}`);
  }
  return (await res.json()) as T;
}

/** Fetch every page of a list endpoint (capped, so a huge repo can't stall the sweep). */
async function ghAll<T = Json>(path: string, token: string, maxPages = 5): Promise<T[]> {
  const out: T[] = [];
  const sep = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= maxPages; page++) {
    const batch = await gh<T[]>(`${path}${sep}per_page=100&page=${page}`, token);
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

/** Run fn over items with at most `limit` in flight. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    }),
  );
  return results;
}

/** Calls whose 403/404 just means "feature off / not available on this plan". */
async function optional<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; status: number; message: string }> {
  try {
    return { ok: true, value: await p };
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404 || err.status === 422)) {
      return { ok: false, status: err.status, message: err.message };
    }
    throw err;
  }
}

const SEV_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function normSeverity(s: unknown): Severity {
  const v = String(s ?? "").toLowerCase();
  if (v === "critical") return "critical";
  if (v === "high" || v === "error") return "high";
  if (v === "medium" || v === "moderate" || v === "warning") return "medium";
  return "low";
}

async function checkRepo(repo: Json, token: string): Promise<{ health: RepoHealth; findings: Finding[] }> {
  const full = String(repo.full_name);
  const name = String(repo.name);
  const htmlUrl = String(repo.html_url);
  const branch = String(repo.default_branch ?? "main");
  const archived = Boolean(repo.archived);
  const findings: Finding[] = [];
  const add = (f: Omit<Finding, "repo">) => findings.push({ repo: name, ...f });

  const [dep, secrets, code, runs, pulls, auto] = await Promise.all([
    optional(ghAll<Json>(`/repos/${full}/dependabot/alerts?state=open`, token)),
    optional(ghAll<Json>(`/repos/${full}/secret-scanning/alerts?state=open`, token)),
    optional(ghAll<Json>(`/repos/${full}/code-scanning/alerts?state=open`, token)),
    optional(gh<{ workflow_runs: Json[] }>(`/repos/${full}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=1&exclude_pull_requests=true`, token)),
    optional(ghAll<Json>(`/repos/${full}/pulls?state=open`, token, 2)),
    optional(gh<{ enabled: boolean }>(`/repos/${full}/automated-security-fixes`, token)),
  ]);

  // ── Vulnerable dependencies ──
  let dependabot: RepoHealth["dependabot"] = null;
  if (dep.ok) {
    dependabot = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const a of dep.value) {
      const adv = (a.security_advisory ?? {}) as Json;
      const vuln = (a.security_vulnerability ?? {}) as Json;
      const pkg = ((vuln.package ?? {}) as Json).name;
      const sev = normSeverity(adv.severity ?? vuln.severity);
      dependabot[sev]++;
      const patched = ((vuln.first_patched_version ?? null) as Json | null)?.identifier;
      add({
        kind: "threat",
        severity: sev,
        title: `${pkg ?? "Dependency"}: ${String(adv.summary ?? "known vulnerability")}`,
        detail: patched ? `Upgrade to ${String(patched)} or later.` : "No patched version yet — consider replacing the package.",
        url: String(a.html_url ?? `${htmlUrl}/security/dependabot`),
      });
    }
  } else if (!archived && /disabled/i.test(dep.message)) {
    add({
      kind: "upkeep", severity: "medium",
      title: "Dependabot alerts are switched off",
      detail: "Vulnerable dependencies won't be reported. Turn on under Settings → Code security.",
      url: `${htmlUrl}/settings/security_analysis`,
    });
  }

  // ── Leaked secrets ──
  let secretAlerts: number | null = null;
  if (secrets.ok) {
    secretAlerts = secrets.value.length;
    for (const s of secrets.value) {
      add({
        kind: "threat", severity: "critical",
        title: `Exposed secret: ${String(s.secret_type_display_name ?? s.secret_type ?? "credential")}`,
        detail: "Rotate this credential now, then close the alert. Deleting the commit is not enough.",
        url: String(s.html_url ?? `${htmlUrl}/security/secret-scanning`),
      });
    }
  }

  // ── Code scanning ──
  let codeAlerts: number | null = null;
  if (code.ok) {
    codeAlerts = code.value.length;
    for (const c of code.value) {
      const rule = (c.rule ?? {}) as Json;
      const sev = normSeverity(rule.security_severity_level ?? rule.severity);
      const loc = (((c.most_recent_instance ?? {}) as Json).location ?? {}) as Json;
      add({
        kind: "threat", severity: sev,
        title: String(rule.description ?? rule.name ?? "Code scanning alert"),
        detail: loc.path ? `${String(loc.path)}${loc.start_line ? `:${String(loc.start_line)}` : ""}` : undefined,
        url: String(c.html_url ?? `${htmlUrl}/security/code-scanning`),
      });
    }
  }

  // ── Build health ──
  let ci: RepoHealth["ci"] = "unknown";
  if (runs.ok) {
    const last = runs.value.workflow_runs?.[0];
    if (!last) ci = "none";
    else if (last.conclusion === "failure" || last.conclusion === "timed_out" || last.conclusion === "startup_failure") {
      ci = "failure";
      add({
        kind: "upkeep", severity: "high",
        title: `Latest build on ${branch} failed`,
        detail: `${String(last.name ?? "Workflow")} — ${String(last.conclusion)}`,
        url: String(last.html_url ?? `${htmlUrl}/actions`),
      });
    } else ci = "success";
  }

  // ── Dependency update PRs waiting ──
  let dependabotPrs = 0;
  if (pulls.ok) {
    const bot = pulls.value.filter((p) => String(((p.user ?? {}) as Json).login ?? "").startsWith("dependabot"));
    dependabotPrs = bot.length;
    const oldest = bot
      .map((p) => Date.parse(String(p.created_at)))
      .filter(Number.isFinite)
      .sort((a, b) => a - b)[0];
    if (bot.length > 0 && oldest && Date.now() - oldest > 14 * 86_400_000) {
      add({
        kind: "upkeep", severity: "medium",
        title: `${bot.length} dependency update PR${bot.length === 1 ? "" : "s"} waiting`,
        detail: "Review and merge Dependabot's PRs — the oldest has been open over two weeks.",
        url: `${htmlUrl}/pulls?q=is%3Apr+is%3Aopen+author%3Aapp%2Fdependabot`,
      });
    }
  }

  // ── Automatic security fixes ──
  if (!archived && dep.ok && auto.ok && !auto.value.enabled) {
    add({
      kind: "upkeep", severity: "low",
      title: "Dependabot security updates are off",
      detail: "Turn them on so fixes for vulnerable packages arrive as PRs automatically.",
      url: `${htmlUrl}/settings/security_analysis`,
    });
  }

  // ── Neglect ──
  const pushedAt = repo.pushed_at ? String(repo.pushed_at) : null;
  const idleDays = pushedAt ? Math.floor((Date.now() - Date.parse(pushedAt)) / 86_400_000) : null;
  if (!archived && idleDays != null && idleDays > STALE_DAYS) {
    add({
      kind: "upkeep", severity: "low",
      title: `No changes in ${Math.round(idleDays / 30)} months`,
      detail: "If it's still live, refresh its dependencies; if it's retired, archive the repo.",
      url: htmlUrl,
    });
  }

  const hasThreat = findings.some((f) => f.kind === "threat");
  const hasUpkeep = findings.some((f) => f.kind === "upkeep");

  return {
    health: {
      name,
      url: htmlUrl,
      private: Boolean(repo.private),
      archived,
      pushed_at: pushedAt,
      status: hasThreat ? "threat" : hasUpkeep ? "upkeep" : "ok",
      dependabot,
      secret_alerts: secretAlerts,
      code_alerts: codeAlerts,
      ci,
      dependabot_prs: dependabotPrs,
    },
    findings,
  };
}

/** Sweep every repo now (no cache). */
export async function runSystemCheck(): Promise<SystemsSnapshot> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) return { configured: false };

  try {
    const ownerFilter = process.env.GITHUB_OWNER?.trim();
    let repos: Json[];
    let owner: string;
    if (ownerFilter) {
      owner = ownerFilter;
      // works for both users and orgs when the token can see them
      const isOrg = await optional(gh(`/orgs/${ownerFilter}`, token));
      repos = isOrg.ok
        ? await ghAll<Json>(`/orgs/${ownerFilter}/repos?type=all`, token, 10)
        : await ghAll<Json>(`/users/${ownerFilter}/repos?type=owner`, token, 10);
    } else {
      const me = await gh<{ login: string }>("/user", token);
      owner = me.login;
      repos = await ghAll<Json>("/user/repos?affiliation=owner&sort=pushed", token, 10);
    }
    repos = repos.filter((r) => !r.fork);

    const results = await pool(repos, CONCURRENCY, (r) => checkRepo(r, token));
    const findings = results
      .flatMap((r) => r.findings)
      .sort((a, b) =>
        (a.kind === b.kind ? 0 : a.kind === "threat" ? -1 : 1) ||
        SEV_RANK[a.severity] - SEV_RANK[b.severity] ||
        a.repo.localeCompare(b.repo));
    const statusRank = { threat: 0, upkeep: 1, ok: 2 } as const;
    const repoHealth = results
      .map((r) => r.health)
      .sort((a, b) => statusRank[a.status] - statusRank[b.status] || a.name.localeCompare(b.name));

    return {
      configured: true,
      checked_at: new Date().toISOString(),
      owner,
      totals: {
        repos: repoHealth.length,
        threats: findings.filter((f) => f.kind === "threat").length,
        upkeep: findings.filter((f) => f.kind === "upkeep").length,
        critical: findings.filter((f) => f.kind === "threat" && f.severity === "critical").length,
        high: findings.filter((f) => f.kind === "threat" && f.severity === "high").length,
      },
      repos: repoHealth,
      findings,
    };
  } catch (err) {
    if (err instanceof GitHubError && err.status === 401) {
      return { configured: true, error: "GitHub rejected GITHUB_TOKEN — it may have expired. Create a new one and update the environment." };
    }
    if (err instanceof GitHubError && err.status === 403 && /rate limit/i.test(err.message)) {
      return { configured: true, error: "GitHub's rate limit was hit — try the check again in an hour." };
    }
    return { configured: true, error: `The system check couldn't reach GitHub (${err instanceof Error ? err.message : "unknown error"}).` };
  }
}

async function readCache(): Promise<{ ts: number; data: SystemsSnapshot } | null> {
  try {
    const rows = await sql`SELECT value FROM settings WHERE key = ${CACHE_KEY}`;
    const raw = (rows[0] as { value: string | null } | undefined)?.value;
    return raw ? (JSON.parse(raw) as { ts: number; data: SystemsSnapshot }) : null;
  } catch {
    return null;
  }
}

async function writeCache(data: SystemsSnapshot): Promise<void> {
  await sql`
    INSERT INTO settings (key, value) VALUES (${CACHE_KEY}, ${JSON.stringify({ ts: Date.now(), data })})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
  `;
}

/**
 * The latest sweep, re-run when older than maxAgeMs (or when fresh is set).
 * Only successful sweeps are cached, so a GitHub blip doesn't stick.
 */
export async function systemsSnapshot(opts: { fresh?: boolean; maxAgeMs?: number } = {}): Promise<SystemsSnapshot> {
  if (!process.env.GITHUB_TOKEN) return { configured: false };
  const maxAge = opts.maxAgeMs ?? CACHE_TTL_MS;
  if (!opts.fresh) {
    const cached = await readCache();
    if (cached && Date.now() - cached.ts < maxAge && cached.data.configured && !cached.data.error) return cached.data;
  }
  const data = await runSystemCheck();
  if (data.configured && !data.error) await writeCache(data).catch(() => {});
  return data;
}

/** Compact form for the advisor's prompt: totals, per-repo status and the top findings. */
export function systemsForPrompt(s: SystemsSnapshot): string {
  if (!s.configured) return "GitHub system check: not configured (GITHUB_TOKEN missing).";
  if (s.error) return `GitHub system check: failed — ${s.error}`;
  const repos = (s.repos ?? []).map((r) => {
    const dep = r.dependabot ? `deps c${r.dependabot.critical}/h${r.dependabot.high}/m${r.dependabot.medium}/l${r.dependabot.low}` : "deps n/a";
    return `${r.name} [${r.status}${r.archived ? ", archived" : ""}${r.private ? "" : ", PUBLIC"}] ${dep}, secrets ${r.secret_alerts ?? "n/a"}, code ${r.code_alerts ?? "n/a"}, ci ${r.ci}, last push ${r.pushed_at?.slice(0, 10) ?? "?"}`;
  });
  const top = (s.findings ?? []).slice(0, 60).map((f) => `- [${f.kind}/${f.severity}] ${f.repo}: ${f.title}${f.detail ? ` — ${f.detail}` : ""}`);
  return [
    `GitHub system check of ${s.owner}'s repositories (checked ${s.checked_at}):`,
    `Totals: ${JSON.stringify(s.totals)}`,
    "Repos:", ...repos,
    top.length ? "Findings (worst first):" : "Findings: none — every repo is clean.",
    ...top,
    (s.findings?.length ?? 0) > top.length ? `…and ${(s.findings?.length ?? 0) - top.length} more lower-priority findings.` : "",
  ].join("\n");
}

/**
 * For the hourly cron: re-sweep every 6 hours and tell Kye (push + email)
 * when critical/high threats appear that he hasn't been told about yet.
 */
export async function cronSystemCheck(): Promise<{ ran: boolean; new_alerts: number; error?: string }> {
  if (!process.env.GITHUB_TOKEN) return { ran: false, new_alerts: 0 };
  const before = await readCache();
  const snap = await systemsSnapshot({ maxAgeMs: CRON_TTL_MS });
  if (snap.error) return { ran: true, new_alerts: 0, error: snap.error };
  if (before && before.data.checked_at === snap.checked_at) return { ran: false, new_alerts: 0 };

  const serious = (snap.findings ?? []).filter((f) => f.kind === "threat" && (f.severity === "critical" || f.severity === "high"));
  const keyOf = (f: Finding) => `${f.repo}|${f.url ?? f.title}`;

  let notified: string[] = [];
  try {
    const rows = await sql`SELECT value FROM settings WHERE key = ${NOTIFIED_KEY}`;
    const raw = (rows[0] as { value: string | null } | undefined)?.value;
    notified = raw ? (JSON.parse(raw) as string[]) : [];
  } catch { /* first run */ }

  const fresh = serious.filter((f) => !notified.includes(keyOf(f)));
  // Remember only what's still open, so a reopened alert notifies again.
  await sql`
    INSERT INTO settings (key, value) VALUES (${NOTIFIED_KEY}, ${JSON.stringify(serious.map(keyOf))})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
  `.catch(() => {});

  if (fresh.length > 0) {
    const repos = [...new Set(fresh.map((f) => f.repo))];
    const title = `${fresh.length} new security threat${fresh.length === 1 ? "" : "s"} in ${repos.length === 1 ? repos[0] : `${repos.length} repos`}`;
    await sendPush("kye", { title, body: fresh.slice(0, 3).map((f) => `${f.repo}: ${f.title}`).join(" · ").slice(0, 180), url: "/directions" });
    const to = process.env.SYSTEMS_NOTIFY_EMAIL ?? process.env.SIGNUP_NOTIFY_EMAIL;
    if (to) {
      await sendEmail({
        to,
        subject: `System check: ${title}`,
        text: [
          "The hub's system check found new critical/high security threats:",
          "",
          ...fresh.map((f) => `• [${f.severity}] ${f.repo}: ${f.title}${f.detail ? `\n  ${f.detail}` : ""}${f.url ? `\n  ${f.url}` : ""}`),
          "",
          "Full report: https://kwinnovationshub.com.au/directions",
        ].join("\n"),
      });
    }
  }
  return { ran: true, new_alerts: fresh.length };
}
