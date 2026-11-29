import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers.ts";
import { closeDb, db, schema as s } from "../../lib/db/index.ts";
import { saveResult } from "../../lib/server/results.ts";
import { submitLead, type LeadInput } from "../../lib/server/leads.ts";
import { MAX_ATTEMPTS, sign, syncToBeta } from "../../lib/server/betaSync.ts";
import { DESIGN_FIXTURES } from "../../lib/fixtures.ts";

beforeEach(resetDb);
after(closeDb);

const SECRET = "test-secret-test-secret-test-secret";
const engine = () => ({ ...structuredClone(DESIGN_FIXTURES.results), account: { ...DESIGN_FIXTURES.results.account, platform: "MT5" as const } });
const ctx = { campaign: "ig-2347", utm: { utm_campaign: "ig-2347", utm_source: "instagram" }, introducedBy: "INTRO7", device: "Android" };
const lead = (r: { id: string; accessToken: string }, over: Partial<LeadInput> = {}): LeadInput => ({
  result_id: r.id, token: r.accessToken, name: "Karim Haddad", email: "karim@example.com", cc: "+961",
  phone: "3 123 456", manage: "Yes, friends and family", consent: true, updates: true, remind: false, ...over,
});

type Call = { url: string; headers: Record<string, string>; body: string };
function beta(status = 200) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
    return new Response(status === 200 ? '{"ok":true}' : '{"error":"x"}', { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function convertedLead(over: Partial<LeadInput> = {}) {
  const r = await saveResult(engine(), ctx);
  const out = await submitLead(lead(r, over), null);
  assert.equal(out.kind, "ok");
  return r;
}

test("does nothing until the shared secret is set", async () => {
  delete process.env.MANAGER_TEST_WEBHOOK_SECRET;
  await convertedLead();
  const b = beta();
  assert.equal((await syncToBeta({ fetchImpl: b.fetchImpl })).skipped, "not configured");
  assert.equal(b.calls.length, 0);
});

test("a lead reaches Beta once, signed, with no score, band or statement data", async () => {
  process.env.MANAGER_TEST_WEBHOOK_SECRET = SECRET;
  const r = await convertedLead();
  const b = beta();
  assert.deepEqual(await syncToBeta({ fetchImpl: b.fetchImpl }), { sent: 1, failed: 0, refused: 0 });
  const c = b.calls[0];
  assert.equal(c.url, "https://betaapp.me/api/manager-test/completions");
  assert.equal(c.headers["x-beta-signature"], `sha256=${sign(SECRET, c.headers["x-beta-timestamp"], c.body)}`);
  const p = JSON.parse(c.body);
  assert.deepEqual(Object.keys(p).sort(), ["completed_at", "consent_contact", "consent_marketing", "country", "email", "introduced_by", "managing", "name", "phone", "result_ref", "retest", "utm"]);
  assert.equal(p.result_ref, r.id);
  assert.equal(p.email, "karim@example.com");
  assert.equal(p.phone, "+9613123456");
  assert.equal(p.managing, "friends_family");
  assert.equal(p.consent_marketing, true);
  assert.equal(p.retest, false);
  assert.equal(p.introduced_by, "INTRO7");
  assert.equal(p.utm.utm_source, "instagram");
  for (const word of ["score", "band", "pillar", "broker", "size", "metric", "flag"]) assert.ok(!c.body.toLowerCase().includes(`"${word}`), `no ${word} in the payload`);
  assert.equal((await syncToBeta({ fetchImpl: b.fetchImpl })).sent, 0, "never sent twice");
});

test("a signed-in retest is sent as a retest", async () => {
  process.env.MANAGER_TEST_WEBHOOK_SECRET = SECRET;
  await convertedLead();
  const b = beta();
  await syncToBeta({ fetchImpl: b.fetchImpl });
  const [a] = await db().select({ id: s.accounts.id }).from(s.accounts);
  await saveResult(engine(), { ...ctx, accountId: a.id });
  await syncToBeta({ fetchImpl: b.fetchImpl, now: new Date(Date.now() + 1000) });
  assert.equal(b.calls.length, 2);
  assert.equal(JSON.parse(b.calls[1].body).retest, true);
});

test("Beta down: retried later with backoff, at most 8 times", async () => {
  process.env.MANAGER_TEST_WEBHOOK_SECRET = SECRET;
  const r = await convertedLead();
  const down = beta(503);
  let now = new Date();
  assert.equal((await syncToBeta({ fetchImpl: down.fetchImpl, now })).failed, 1);
  assert.equal((await syncToBeta({ fetchImpl: down.fetchImpl, now })).failed, 0, "not again before its next attempt time");
  for (let i = 0; i < 20; i++) { now = new Date(now.getTime() + 7 * 3600_000); await syncToBeta({ fetchImpl: down.fetchImpl, now }); }
  const [row] = await db().select().from(s.results).where(eq(s.results.id, r.id));
  assert.equal(row.betaSyncAttempts, MAX_ATTEMPTS);
  assert.equal(down.calls.length, MAX_ATTEMPTS);
  assert.equal(row.betaSyncedAt, null);
});

test("a completion Beta refuses as invalid is not retried", async () => {
  process.env.MANAGER_TEST_WEBHOOK_SECRET = SECRET;
  await convertedLead();
  const bad = beta(422);
  assert.equal((await syncToBeta({ fetchImpl: bad.fetchImpl })).refused, 1);
  await syncToBeta({ fetchImpl: bad.fetchImpl, now: new Date(Date.now() + 30 * 86400_000) });
  assert.equal(bad.calls.length, 1);
});

test("Beta's endpoint not deployed yet (404): retried, not dropped", async () => {
  process.env.MANAGER_TEST_WEBHOOK_SECRET = SECRET;
  await convertedLead();
  const missing = beta(404);
  assert.equal((await syncToBeta({ fetchImpl: missing.fetchImpl })).failed, 1);
  const ok = beta();
  assert.equal((await syncToBeta({ fetchImpl: ok.fetchImpl, now: new Date(Date.now() + 3 * 60_000) })).sent, 1);
});

test("a result held for another account's owner waits until they sign in", async () => {
  process.env.MANAGER_TEST_WEBHOOK_SECRET = SECRET;
  await convertedLead();
  const b = beta();
  await syncToBeta({ fetchImpl: b.fetchImpl });
  const r2 = await saveResult(engine(), ctx);
  await submitLead(lead(r2), null); // same email, not signed in: pending
  await syncToBeta({ fetchImpl: b.fetchImpl, now: new Date(Date.now() + 1000) });
  assert.equal(b.calls.length, 1, "the pending result is not sent");
});
