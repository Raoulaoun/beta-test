// Completions to Beta's main CRM (Raoul, 29 Nov 2026). The Manager Test stays its own product
// with its own CRM; Beta's CRM only learns that a person took the test, so its webinar program
// can skip the "take the Manager Test" nudge, count completions in its reports, and invite the
// person to its sessions.
//
// What goes to Beta: the lead's contact details and consents, their answer to "managing money for
// others", their source, the date, and whether it was a retest. Never the score, band, pillars,
// metrics, red flags, broker or account size: those come from an uploaded statement, and Beta's
// platform keeps no track-record numbers without broker-data lineage (its rule P2). They stay here.
//
// How: a sweep sends every converted result not yet sent (lead form, sign-in claims and retests
// alike, and the backlog the first time), signed with MANAGER_TEST_WEBHOOK_SECRET. It runs right
// after those actions and every 5 minutes (instrumentation.ts). Bounded retries with backoff; a
// result Beta refuses as invalid is not retried. Beta records each result once (by its id), so a
// repeat send is harmless.
import { createHmac } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db, schema as s } from "../db/index.ts";

export const MAX_ATTEMPTS = 8;
const DEFAULT_ENDPOINT = "https://betaapp.me/api/manager-test/completions";

export type Completion = {
  result_ref: string;
  completed_at: string;
  retest: boolean;
  email: string;
  name: string | null;
  phone: string | null;
  country: string | null;
  managing: "no" | "friends_family" | "formal" | null;
  consent_contact: boolean;
  consent_marketing: boolean;
  utm: Record<string, string>;
  introduced_by: string | null;
};

/** The signature Beta checks: HMAC-SHA256 of "<timestamp>.<body>", hex. */
export function sign(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

type Row = {
  id: string; createdAt: Date; utm: Record<string, string> | null; introducedBy: string | null;
  email: string; name: string | null; phone: string | null; country: string | null;
  managing: Completion["managing"]; consentContact: boolean; consentMarketing: boolean;
  accountSource: { utm?: Record<string, string> } | null; accountIntroducedBy: string | null; earlier: number;
};

/** The payload for one result: contact, consents, answer, source; nothing from the statement. */
export function completionOf(r: Row): Completion {
  return {
    result_ref: r.id,
    completed_at: r.createdAt.toISOString(),
    retest: r.earlier > 0,
    email: r.email,
    name: r.name,
    phone: r.phone,
    country: r.country,
    managing: r.managing,
    consent_contact: r.consentContact,
    consent_marketing: r.consentMarketing,
    utm: { ...(r.accountSource?.utm ?? {}), ...(r.utm ?? {}) },
    introduced_by: r.introducedBy ?? r.accountIntroducedBy,
  };
}

let warned = false;

export type SyncOutcome = { sent: number; failed: number; refused: number; skipped?: string };

/** Sends up to `limit` due completions. Never throws: a failure is kept for the next run. */
export async function syncToBeta(opts: { limit?: number; now?: Date; fetchImpl?: typeof fetch } = {}): Promise<SyncOutcome> {
  const secret = process.env.MANAGER_TEST_WEBHOOK_SECRET;
  if (!secret) {
    if (!warned) { console.warn("beta-sync: MANAGER_TEST_WEBHOOK_SECRET is not set; completions are kept until it is"); warned = true; }
    return { sent: 0, failed: 0, refused: 0, skipped: "not configured" };
  }
  const endpoint = process.env.BETA_CRM_COMPLETIONS_URL || DEFAULT_ENDPOINT;
  const now = opts.now ?? new Date();
  const doFetch = opts.fetchImpl ?? fetch;
  const out: SyncOutcome = { sent: 0, failed: 0, refused: 0 };
  let rows: Row[];
  try {
    rows = await db()
      .select({
        id: s.results.id, createdAt: s.results.createdAt, utm: s.results.utm, introducedBy: s.results.introducedBy,
        email: s.accounts.email, name: s.accounts.name, phone: s.accounts.phone, country: s.accounts.country,
        managing: s.accounts.managingForOthers, consentContact: s.accounts.consentContact, consentMarketing: s.accounts.consentMarketing,
        accountSource: s.accounts.source, accountIntroducedBy: s.accounts.introducedBy,
        earlier: sql<number>`(select count(*)::int from ${s.results} r2 where r2.account_id = ${s.results.accountId} and r2.created_at < ${s.results.createdAt})`,
      })
      .from(s.results)
      .innerJoin(s.accounts, eq(s.accounts.id, s.results.accountId))
      .where(and(
        isNotNull(s.results.convertedAt), isNull(s.results.betaSyncedAt), lt(s.results.betaSyncAttempts, MAX_ATTEMPTS),
        or(isNull(s.results.betaSyncNextAt), lt(s.results.betaSyncNextAt, now)),
      ))
      .orderBy(asc(s.results.createdAt))
      .limit(opts.limit ?? 50) as Row[];
  } catch (e) {
    console.error("beta-sync: could not read results:", e instanceof Error ? e.message : e);
    return out;
  }
  for (const r of rows) {
    const body = JSON.stringify(completionOf(r));
    const ts = String(Math.floor(now.getTime() / 1000));
    let status = 0, err = "";
    try {
      const res = await doFetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-timestamp": ts, "x-beta-signature": `sha256=${sign(secret, ts, body)}` },
        body, signal: AbortSignal.timeout(10_000),
      });
      status = res.status;
      if (!res.ok) err = `${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`;
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    if (status >= 200 && status < 300) {
      await db().update(s.results).set({ betaSyncedAt: now, betaSyncError: null, betaSyncNextAt: null }).where(eq(s.results.id, r.id));
      out.sent++;
      continue;
    }
    // A refusal for the payload itself (4xx other than 401/403/404/408/429) won't change on retry.
    // 404 is retried: Beta's endpoint may not be deployed yet.
    const refused = status >= 400 && status < 500 && ![401, 403, 404, 408, 429].includes(status);
    const [cur] = await db().select({ a: s.results.betaSyncAttempts }).from(s.results).where(eq(s.results.id, r.id));
    const attempts = refused ? MAX_ATTEMPTS : (cur?.a ?? 0) + 1;
    await db().update(s.results).set({
      betaSyncAttempts: attempts, betaSyncError: err.slice(0, 300),
      betaSyncNextAt: new Date(now.getTime() + Math.min(360, 2 ** attempts) * 60_000),
    }).where(eq(s.results.id, r.id));
    if (refused) out.refused++; else out.failed++;
    console.warn(`beta-sync: result not sent (${refused ? "refused" : `attempt ${attempts} of ${MAX_ATTEMPTS}`}): ${err.slice(0, 120)}`);
  }
  return out;
}

/** Fire and forget after a lead, a sign-in or a retest: the 5-minute sweep catches anything missed. */
export function syncSoon(): void {
  void syncToBeta().catch(() => undefined);
}
