// GitHub Action entry: reads the inputs, calls SpecStream, writes the DORA files, the Step Summary and the outputs.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  ApiError,
  B0501_COLUMNS,
  B0502_COLUMNS,
  diffSnapshots,
  freeCheck,
  keyedCheck,
  parseDomains,
  sharedFourthParties,
  snapshot,
  summaryMarkdown,
  toCsv,
} from "./lib.mjs";

const input = (name, fallback = "") => {
  const value = process.env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
};
const flag = (name, fallback) => /^(1|true|yes|on)$/i.test(input(name, String(fallback)));
const workspace = process.env.GITHUB_WORKSPACE || process.cwd();

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const text = String(value);
  if (!file) return console.log(`${name}=${text}`);
  const mark = `ghadelimiter_${Math.random().toString(36).slice(2)}`;
  appendFileSync(file, `${name}<<${mark}\n${text}\n${mark}\n`);
}

function writeSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, markdown);
  else console.log(markdown);
}

async function main() {
  const apiKey = input("api-key");
  if (apiKey) console.log(`::add-mask::${apiKey}`);
  const file = input("domains-file");
  const fileText = file ? readFileSync(resolve(workspace, file), "utf8") : "";
  const { domains, invalid } = parseDomains(input("domains"), fileText);
  if (!domains.length) {
    throw new Error("Give at least one ICT provider domain in `domains` or `domains-file`, for example stripe.com.");
  }
  const failOnError = flag("fail-on-error", false);
  const failOnChange = flag("fail-on-change", false);
  const writeCsv = flag("write-csv", true);
  const outDir = resolve(workspace, input("output-dir", "dora-register"));

  let result;
  try {
    result = apiKey
      ? await keyedCheck(domains, apiKey, { runId: `${process.env.GITHUB_RUN_ID || "local"}-${process.env.GITHUB_RUN_ATTEMPT || "1"}` })
      : await freeCheck(domains);
  } catch (error) {
    if (!(error instanceof ApiError) || failOnError) throw error;
    const signup = error.signupUrl || "https://specstream.ai/signup?src=github_action";
    const message =
      error.code === "rate_limited"
        ? `The free check reached its daily limit on this runner's address. Add an \`api-key\` ([free sign up, $2 of credit](${signup})) to run it on every build.`
        : `SpecStream did not answer: ${error.message}`;
    console.log(`::warning title=DORA subprocessor check::${message.replace(/\[|\]\([^)]*\)|`/g, "")}`);
    writeSummary(`## DORA subprocessor check by SpecStream\n\n${message}\n`);
    setOutput("matched", "0");
    setOutput("changes", "0");
    return;
  }

  const shared = sharedFourthParties(result.links);
  const now = snapshot(result, apiKey ? "api" : "free");

  let changes = null;
  const baselinePath = input("baseline");
  if (baselinePath) {
    const path = resolve(workspace, baselinePath);
    if (existsSync(path)) {
      changes = diffSnapshots(JSON.parse(readFileSync(path, "utf8")), now);
    } else {
      console.log(`No baseline at ${baselinePath} yet; this run's snapshot becomes the first one.`);
    }
  }

  const files = [];
  mkdirSync(outDir, { recursive: true });
  const snapshotPath = join(outDir, "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify(now, null, 2) + "\n");
  files.push(relative(workspace, snapshotPath));
  if (writeCsv) {
    const b0501 = join(outDir, "B_05.01.csv");
    const b0502 = join(outDir, "B_05.02.csv");
    writeFileSync(b0501, toCsv(B0501_COLUMNS, result.vendors));
    writeFileSync(b0502, toCsv(B0502_COLUMNS, result.links));
    files.push(relative(workspace, b0501), relative(workspace, b0502));
    setOutput("b0501-csv", b0501);
    setOutput("b0502-csv", b0502);
  }

  const markdown = summaryMarkdown({ domains, result, shared, changes, invalid, keyed: Boolean(apiKey), files });
  writeSummary(markdown);

  const changed = changes ? changes.length : 0;
  setOutput("matched", String(result.vendors.length));
  setOutput("subprocessor-links", String(result.links.length));
  setOutput("shared-fourth-parties", String(shared.length));
  setOutput("unmatched", result.unmatched.join(","));
  setOutput("changes", String(changed));
  setOutput("changes-json", JSON.stringify(changes || []));
  setOutput("snapshot", snapshotPath);
  setOutput("summary", markdown);
  console.log(
    `${result.vendors.length} of ${domains.length} providers matched, ${result.links.length} subprocessor rows, ${shared.length} shared fourth parties${changes ? `, ${changed} changed providers` : ""}.`
  );
  if (result.chargedCents) console.log(`Charged ${(result.chargedCents / 100).toFixed(2)} USD to your SpecStream balance.`);

  if (failOnChange && changed) {
    process.exitCode = 1;
    console.log(`::error title=DORA subprocessor check::${changed} ICT providers changed their subprocessors since the baseline.`);
  }
}

main().catch((error) => {
  console.log(`::error title=DORA subprocessor check::${error.message}`);
  process.exitCode = 1;
});
