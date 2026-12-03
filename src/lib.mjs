// Pure helpers for the SpecStream DORA subprocessor check action: input parsing, API calls,
// DORA Register of Information CSV files (B_05.01 and B_05.02), change detection and Markdown.
// No dependencies: Node's own fetch and fs.

export const API = "https://api.specstream.ai";
export const FREE_BATCH = 25;
const UTM = "utm_source=github_action&utm_medium=dora_subprocessor_check";

// ESA ITS on the register of information (Regulation (EU) 2024/2956), as SpecStream's API names the columns.
export const B0501_COLUMNS = [
  "provider_domain",
  "provider_legal_name",
  "provider_lei",
  "provider_country",
  "ultimate_parent_lei",
  "registration_status",
  "subprocessors_count",
  "subprocessors_with_lei",
];
export const B0502_COLUMNS = [
  "provider_domain",
  "provider_legal_name",
  "provider_lei",
  "provider_country",
  "ultimate_parent_lei",
  "subcontracting_rank",
  "subprocessor_name",
  "subprocessor_domain",
  "subprocessor_lei",
  "processing_countries",
  "service_scope",
  "source_url",
  "last_verified_utc",
];

const DOMAIN = /^(?=.{3,253}$)(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+$/;

export function normalizeDomain(raw) {
  let text = String(raw ?? "").trim().toLowerCase();
  if (!text) return "";
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  text = text.split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/\.$/, "");
  if (text.startsWith("www.")) text = text.slice(4);
  return DOMAIN.test(text) ? text : "";
}

// Commas, spaces, semicolons and new lines separate; # starts a comment; a CSV's first column works.
export function parseDomains(...sources) {
  const seen = new Set();
  const out = [];
  const invalid = [];
  for (const source of sources) {
    for (const line of String(source ?? "").split(/\r?\n/)) {
      const body = line.replace(/#.*$/, "");
      for (const piece of body.split(/[,\s;]+/)) {
        if (!piece) continue;
        const domain = normalizeDomain(piece.replace(/^"|"$/g, ""));
        if (!domain) {
          if (!/^(domain|vendor|vendors|domains|provider)$/i.test(piece)) invalid.push(piece);
        } else if (!seen.has(domain)) {
          seen.add(domain);
          out.push(domain);
        }
      }
    }
  }
  return { domains: out, invalid };
}

// A file gives one domain per line, in its first column, so a CSV with a name column reads cleanly.
export function firstColumn(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").split(/[,;\t]/)[0].trim().replace(/^"|"$/g, ""))
    .join("\n");
}

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", signupUrl = "" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.signupUrl = signupUrl;
  }
}

async function call(fetchImpl, url, { method = "GET", body, apiKey, headers: extra = {} } = {}) {
  const headers = { accept: "application/json", "user-agent": "specstream-dora-subprocessor-check-action/1", ...extra };
  if (body) headers["content-type"] = "application/json";
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  let response;
  try {
    response = await fetchImpl(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch (error) {
    throw new ApiError(`Could not reach ${new URL(url).host}: ${error.message}`, { code: "network" });
  }
  let doc = null;
  try {
    doc = await response.json();
  } catch {
    doc = null;
  }
  if (!response.ok || (doc && doc.ok === false)) {
    const error = (doc && (doc.error || doc.detail)) || {};
    const message = typeof error === "string" ? error : error.message || `HTTP ${response.status}`;
    const signup = error.signup_url ? new URL(error.signup_url, "https://specstream.ai").href : "";
    throw new ApiError(message, { status: response.status, code: error.code || "", signupUrl: signup });
  }
  return doc;
}

// Free: POST /v1/public/tools/dora-check, 25 vendor domains per call, no key.
// Returns one merged result for every batch.
export async function freeCheck(domains, { base = API, fetchImpl = fetch } = {}) {
  const merged = { vendors: [], unmatched: [], links: [], complete: true, remaining: null };
  for (let start = 0; start < domains.length; start += FREE_BATCH) {
    const batch = domains.slice(start, start + FREE_BATCH);
    const doc = await call(fetchImpl, `${base}/v1/public/tools/dora-check`, { method: "POST", body: { domains: batch } });
    const data = doc.data || {};
    merged.remaining = data.remaining ?? merged.remaining;
    merged.unmatched.push(...(data.unmatched_domains || []));
    const vendors = data.matched_vendors || [];
    merged.vendors.push(...vendors);
    const byDomain = new Map(vendors.map((vendor) => [vendor.provider_domain, vendor]));
    // The free answer lists every shared fourth party and up to 50 in all, with the vendors that use each,
    // and up to 25 full sample rows. Links are rebuilt from the map; a sample row fills in its details.
    const samples = new Map();
    for (const row of data.sample_b0502_rows || []) samples.set(`${row.provider_domain}|${row.subprocessor_name}`, row);
    const map = data.concentration_map || [];
    if (Number(data.unique_fourth_parties || 0) > map.length) merged.complete = false;
    for (const fourth of map) {
      for (const domain of fourth.dependent_vendors || []) {
        const vendor = byDomain.get(domain) || {};
        const sample = samples.get(`${domain}|${fourth.legal_name}`) || samples.get(`${domain}|${fourth.subprocessor_name}`);
        merged.links.push(
          sample
            ? { ...sample }
            : {
                provider_domain: domain,
                provider_legal_name: vendor.provider_legal_name || "",
                provider_lei: vendor.provider_lei || "",
                provider_country: vendor.provider_country || "",
                ultimate_parent_lei: vendor.ultimate_parent_lei || "",
                subcontracting_rank: 2,
                subprocessor_name: fourth.legal_name || fourth.subprocessor_name || "",
                subprocessor_domain: fourth.subprocessor_domain || "",
                subprocessor_lei: fourth.subprocessor_lei || "",
                processing_countries: "",
                service_scope: "",
                source_url: "",
                last_verified_utc: "",
              }
        );
      }
    }
  }
  return merged;
}

// With a key: GET /v1/data/dora/subprocessors per vendor, every B_05.02 row, $0.05 a found vendor.
// A domain with no tracked list answers 404 and is not charged. Idempotency keys make a rerun free.
export async function keyedCheck(domains, apiKey, { base = API, fetchImpl = fetch, runId = "" } = {}) {
  const merged = { vendors: [], unmatched: [], links: [], complete: true, remaining: null, chargedCents: 0 };
  for (const domain of domains) {
    let doc;
    try {
      doc = await call(fetchImpl, `${base}/v1/data/dora/subprocessors?domain=${encodeURIComponent(domain)}&format=json`, {
        apiKey,
        headers: runId ? { "idempotency-key": `gha-${runId}-${domain}`.slice(0, 128) } : {},
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        merged.unmatched.push(domain);
        continue;
      }
      throw error;
    }
    const rows = doc.rows || [];
    merged.vendors.push({
      ...(doc.provider || {}),
      provider_domain: doc.provider?.provider_domain || domain,
      subprocessors_count: rows.length,
      subprocessors_with_lei: rows.filter((row) => row.subprocessor_lei).length,
    });
    merged.links.push(...rows);
    merged.chargedCents += Number(doc.billing?.charged_cents || 0);
  }
  return merged;
}

// Fourth parties used by two or more of the checked vendors: the concentration DORA Article 28 asks about.
export function sharedFourthParties(links) {
  const by = new Map();
  for (const link of links) {
    const key = (link.subprocessor_lei || link.subprocessor_name || "").toLowerCase();
    if (!key) continue;
    const entry = by.get(key) || { name: link.subprocessor_name, lei: link.subprocessor_lei, domain: link.subprocessor_domain, vendors: new Set() };
    entry.vendors.add(link.provider_domain);
    by.set(key, entry);
  }
  return [...by.values()]
    .map((entry) => ({ ...entry, vendors: [...entry.vendors].sort() }))
    .filter((entry) => entry.vendors.length >= 2)
    .sort((a, b) => b.vendors.length - a.vendors.length || a.name.localeCompare(b.name));
}

const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export function toCsv(columns, rows) {
  const lines = [columns.join(",")];
  for (const row of rows) lines.push(columns.map((column) => csvCell(row[column])).join(","));
  return lines.join("\r\n") + "\r\n";
}

// What a later run compares against: each vendor's subprocessors by name.
export function snapshot(result, mode) {
  const vendors = {};
  for (const vendor of result.vendors) {
    vendors[vendor.provider_domain] = { count: Number(vendor.subprocessors_count || 0), subprocessors: [] };
  }
  for (const link of result.links) {
    const entry = vendors[link.provider_domain];
    if (entry && link.subprocessor_name && !entry.subprocessors.includes(link.subprocessor_name)) {
      entry.subprocessors.push(link.subprocessor_name);
    }
  }
  for (const entry of Object.values(vendors)) {
    entry.subprocessors.sort();
    entry.complete = entry.subprocessors.length === entry.count;
  }
  return { version: 1, checked_at: new Date().toISOString(), mode, vendors };
}

// Added and removed subprocessors per vendor. Where either side holds only part of a vendor's list
// (the free check caps its map), only the change in count is reported for that vendor.
export function diffSnapshots(before, after) {
  const changes = [];
  if (!before || !before.vendors) return changes;
  for (const [domain, now] of Object.entries(after.vendors)) {
    const then = before.vendors[domain];
    if (!then) {
      changes.push({ vendor: domain, kind: "new vendor", added: now.subprocessors, removed: [], countBefore: null, countAfter: now.count });
      continue;
    }
    if (then.complete && now.complete) {
      const added = now.subprocessors.filter((name) => !then.subprocessors.includes(name));
      const removed = then.subprocessors.filter((name) => !now.subprocessors.includes(name));
      if (added.length || removed.length) {
        changes.push({ vendor: domain, kind: "list", added, removed, countBefore: then.count, countAfter: now.count });
      }
    } else if (then.count !== now.count) {
      changes.push({ vendor: domain, kind: "count", added: [], removed: [], countBefore: then.count, countAfter: now.count });
    }
  }
  return changes;
}

const cell = (value) => String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const plural = (n, word, many = `${word}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? word : many}`;

export function monitorUrl(domains) {
  const list = encodeURIComponent(domains.slice(0, 100).join(","));
  return `https://specstream.ai/v1/data/subprocessors/feeds/checkout?tier=dora_monitor&vendors=${list}&${UTM}`;
}

export function summaryMarkdown({ domains, result, shared, changes = null, invalid = [], keyed = false, files = [] }) {
  const lines = [];
  const links = result.links.length;
  const total = result.vendors.reduce((sum, vendor) => sum + Number(vendor.subprocessors_count || 0), 0);
  lines.push("## DORA subprocessor check by SpecStream");
  lines.push("");
  lines.push(
    `${plural(domains.length, "ICT provider")} checked, ${result.vendors.length} with a published subprocessor list, ${plural(total, "subprocessor link")} in all, ${plural(shared.length, "fourth party", "fourth parties")} shared by two or more providers.`
  );
  lines.push("");
  if (result.vendors.length) {
    lines.push("| ICT provider | Legal name | LEI | Country | Subprocessors | With LEI |");
    lines.push("| --- | --- | --- | --- | ---: | ---: |");
    for (const vendor of result.vendors) {
      lines.push(
        `| ${cell(vendor.provider_domain)} | ${cell(vendor.provider_legal_name)} | ${vendor.provider_lei ? `\`${cell(vendor.provider_lei)}\`` : ""} | ${cell(vendor.provider_country)} | ${Number(vendor.subprocessors_count || 0)} | ${Number(vendor.subprocessors_with_lei || 0)} |`
      );
    }
    lines.push("");
  }
  if (shared.length) {
    lines.push("### Shared fourth parties");
    lines.push("");
    lines.push("Concentration risk under DORA Article 28: one subprocessor behind several of your ICT providers.");
    lines.push("");
    lines.push("| Fourth party | LEI | Providers using it | Share |");
    lines.push("| --- | --- | --- | ---: |");
    for (const entry of shared.slice(0, 25)) {
      const pct = result.vendors.length ? Math.round((100 * entry.vendors.length) / result.vendors.length) : 0;
      lines.push(`| ${cell(entry.name)} | ${entry.lei ? `\`${cell(entry.lei)}\`` : ""} | ${cell(entry.vendors.join(", "))} | ${pct}% |`);
    }
    lines.push("");
  }
  if (changes !== null) {
    lines.push("### Changes since the baseline");
    lines.push("");
    if (!changes.length) {
      lines.push("No subprocessor was added or removed.");
    } else {
      lines.push("| ICT provider | Added | Removed | Count |");
      lines.push("| --- | --- | --- | ---: |");
      for (const change of changes) {
        const count = change.countBefore === null ? `${change.countAfter}` : `${change.countBefore} → ${change.countAfter}`;
        lines.push(`| ${cell(change.vendor)}${change.kind === "new vendor" ? " (new)" : ""} | ${cell(change.added.join(", "))} | ${cell(change.removed.join(", "))} | ${count} |`);
      }
    }
    lines.push("");
  }
  if (result.unmatched.length) {
    lines.push(`No published subprocessor list tracked yet: ${result.unmatched.join(", ")}.`);
    lines.push("");
  }
  if (invalid.length) {
    lines.push(`Skipped, not a domain name: ${invalid.map((item) => `\`${cell(item)}\``).join(", ")}.`);
    lines.push("");
  }
  if (files.length) {
    lines.push(`Register of Information files: ${files.map((file) => `\`${file}\``).join(", ")}.`);
    lines.push("");
  }
  if (!keyed && (!result.complete || links < total)) {
    lines.push(
      `The free check lists every shared fourth party and up to 50 in all, so the B_05.02 file holds ${plural(links, "row")} of ${total.toLocaleString("en-US")}. Add an \`api-key\` for every row with processing countries, service scope and source URL, at $0.05 a provider.`
    );
    lines.push("");
  }
  lines.push(
    `Get every subprocessor your ICT providers add or drop, dated with its source, each week: [EU DORA Subprocessor Monitor](${monitorUrl(domains)}), up to 100 providers for $199 a month. Data from the [SpecStream DORA API](https://specstream.ai/dora-api?${UTM}).`
  );
  return lines.join("\n") + "\n";
}
