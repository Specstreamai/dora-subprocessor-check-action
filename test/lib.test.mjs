import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ApiError,
  B0502_COLUMNS,
  diffSnapshots,
  firstColumn,
  freeCheck,
  keyedCheck,
  monitorUrl,
  parseDomains,
  sharedFourthParties,
  snapshot,
  summaryMarkdown,
  toCsv,
} from "../src/lib.mjs";

// dora_check.json is SpecStream's answer for stripe.com, datadoghq.com, notion.so and no-list-example.com (Dec 3, 2026).
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const reply = (doc, status = 200) => ({ ok: status < 400, status, json: async () => doc });
const DOMAINS = ["stripe.com", "datadoghq.com", "notion.so", "no-list-example.com"];

test("parseDomains reads lists, CSV first columns and URLs", () => {
  const { domains, invalid } = parseDomains("stripe.com, https://www.datadoghq.com/legal", "domain,name\nnotion.so,Notion\n# skip\n???");
  assert.deepEqual(domains, ["stripe.com", "datadoghq.com", "notion.so"]);
  assert.ok(invalid.includes("???"));
});

test("a provider file is read by its first column only", () => {
  const file = "domain,name,parent\nstripe.com,Stripe,payments.example.com\ndatadoghq.com;Datadog\n";
  assert.deepEqual(parseDomains("", firstColumn(file)), { domains: ["stripe.com", "datadoghq.com"], invalid: [] });
});

test("free check posts batches of 25 and rebuilds provider to subprocessor links", async () => {
  const seen = [];
  const doc = fixture("dora_check");
  const fetchImpl = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return reply(doc);
  };
  const many = Array.from({ length: 30 }, (_, i) => `vendor${i}.com`);
  await freeCheck(many, { fetchImpl });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, "https://api.specstream.ai/v1/public/tools/dora-check");
  assert.equal(seen[0].body.domains.length, 25);
  assert.equal(seen[1].body.domains.length, 5);

  const result = await freeCheck(DOMAINS, { fetchImpl: async () => reply(doc) });
  assert.equal(result.vendors.length, 2);
  assert.deepEqual(result.unmatched, ["notion.so", "no-list-example.com"]);
  assert.equal(result.complete, false, "57 fourth parties, 50 on the free map");
  const aws = result.links.filter((link) => link.subprocessor_lei === "2549000I2PRQGGIGCA75");
  assert.deepEqual(aws.map((link) => link.provider_domain).sort(), ["datadoghq.com", "stripe.com"]);
  const sampled = result.links.find((link) => link.provider_domain === "datadoghq.com" && link.subprocessor_name === "AMAZON WEB SERVICES, INC.");
  assert.equal(sampled.source_url, "https://www.datadoghq.com/legal/subprocessors/", "a sample row fills in its details");
});

test("shared fourth parties are the ones behind two or more providers", async () => {
  const doc = fixture("dora_check");
  const result = await freeCheck(DOMAINS, { fetchImpl: async () => reply(doc) });
  const shared = sharedFourthParties(result.links);
  assert.equal(shared.length, doc.data.shared_fourth_parties_count);
  assert.ok(shared.every((entry) => entry.vendors.length >= 2));
});

test("keyed check calls the metered API per provider, skips 404 for free, sends an idempotency key", async () => {
  const doc = fixture("dora_check").data;
  const rows = doc.sample_b0502_rows.filter((row) => row.provider_domain === "stripe.com");
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (url.includes("domain=no-list-example.com")) {
      return reply({ ok: false, error: { code: "domain_not_found", message: "No list." }, billing: { charged_cents: 0 } }, 404);
    }
    return reply({ ok: true, provider: doc.matched_vendors[0], subprocessors_count: rows.length, rows, billing: { charged_cents: 5 } });
  };
  const result = await keyedCheck(["stripe.com", "no-list-example.com"], "sk_test", { fetchImpl, runId: "42" });
  assert.equal(seen[0].url, "https://api.specstream.ai/v1/data/dora/subprocessors?domain=stripe.com&format=json");
  assert.equal(seen[0].init.headers.authorization, "Bearer sk_test");
  assert.equal(seen[0].init.headers["idempotency-key"], "gha-42-stripe.com");
  assert.deepEqual(result.unmatched, ["no-list-example.com"]);
  assert.equal(result.links.length, rows.length);
  assert.equal(result.vendors[0].subprocessors_count, rows.length);
  assert.equal(result.chargedCents, 5);
});

test("rate limit becomes an ApiError with the sign up link", async () => {
  await assert.rejects(
    freeCheck(["stripe.com"], { fetchImpl: async () => reply(fixture("rate_limited"), 429) }),
    (error) => error instanceof ApiError && error.code === "rate_limited"
  );
});

test("CSV has the ESA column order and neutralizes formulas", () => {
  const csv = toCsv(B0502_COLUMNS, [{ provider_domain: "a.com", subprocessor_name: "=HYPERLINK(1)", service_scope: 'Say "hi", ok' }]);
  const [head, row] = csv.trim().split("\r\n");
  assert.equal(head, B0502_COLUMNS.join(","));
  assert.match(row, /'=HYPERLINK\(1\)/);
  assert.match(row, /"Say ""hi"", ok"/);
});

test("diff reports added and removed names on full lists, counts on partial ones", () => {
  const full = (names) => ({ count: names.length, subprocessors: names, complete: true });
  const before = { vendors: { "a.com": full(["X", "Y"]), "b.com": { count: 60, subprocessors: ["Q"], complete: false } } };
  const after = { vendors: { "a.com": full(["Y", "Z"]), "b.com": { count: 61, subprocessors: ["Q"], complete: false }, "c.com": full(["W"]) } };
  const changes = diffSnapshots(before, after);
  assert.deepEqual(changes.find((c) => c.vendor === "a.com"), { vendor: "a.com", kind: "list", added: ["Z"], removed: ["X"], countBefore: 2, countAfter: 2 });
  assert.equal(changes.find((c) => c.vendor === "b.com").kind, "count");
  assert.equal(changes.find((c) => c.vendor === "c.com").kind, "new vendor");
  assert.deepEqual(diffSnapshots(after, after), []);
});

test("summary names providers, shared fourth parties, changes, the monitor, and has no dashes in prose", async () => {
  const doc = fixture("dora_check");
  const result = await freeCheck(DOMAINS, { fetchImpl: async () => reply(doc) });
  const shared = sharedFourthParties(result.links);
  const now = snapshot(result, "free");
  const md = summaryMarkdown({ domains: DOMAINS, result, shared, changes: [], files: ["dora-register/B_05.02.csv"] });
  assert.match(md, /4 ICT providers checked, 2 with a published subprocessor list, 62 subprocessor links in all, 5 fourth parties shared by two or more providers/);
  assert.match(md, /\| stripe\.com \| STRIPE PAYMENTS EUROPE, LIMITED \| `549300DSKP4KJP52XY61` \| IE \| 46 \| 26 \|/);
  assert.match(md, /AMAZON WEB SERVICES, INC\. \| `2549000I2PRQGGIGCA75` \| datadoghq\.com, stripe\.com \| 100% \|/);
  assert.match(md, /No subprocessor was added or removed\./);
  assert.match(md, /No published subprocessor list tracked yet: notion\.so, no-list-example\.com\./);
  assert.ok(md.includes(monitorUrl(DOMAINS)));
  assert.match(md, /\$199 a month/);
  for (const entry of Object.values(now.vendors)) assert.equal(entry.complete, entry.subprocessors.length === entry.count);
  const prose = md.split("\n").filter((line) => !line.startsWith("|"));
  for (const line of prose) assert.doesNotMatch(line, /\s[-–—]\s|–|—/, line);
});
