# SpecStream DORA Subprocessor Check

[![test](https://github.com/Specstreamai/dora-subprocessor-check-action/actions/workflows/test.yml/badge.svg)](https://github.com/Specstreamai/dora-subprocessor-check-action/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Map the subprocessors behind your ICT third party providers for the EU Digital Operational Resilience Act (DORA), see which fourth parties several providers share, and write Register of Information files for templates `B_05.01` and `B_05.02` (Regulation (EU) 2024/2956). Free, with no key and no sign up.

Each subprocessor comes from the provider's own published list, matched to its LEI from GLEIF, with its source URL and the date it was read. The same data runs the free [DORA Subprocessor Check](https://specstream.ai/tools/dora-subprocessor-check?utm_source=github_action&utm_medium=dora_subprocessor_check) and the [DORA API](https://specstream.ai/dora-api?utm_source=github_action&utm_medium=dora_subprocessor_check).

## Quick start

```yaml
name: DORA register
on:
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:

jobs:
  dora:
    runs-on: ubuntu-latest
    steps:
      - uses: Specstreamai/dora-subprocessor-check-action@v1
        with:
          domains: stripe.com, datadoghq.com, slack.com, atlassian.com
```

For Stripe and Datadog on December 3, 2026, the run page showed:

| ICT provider | Legal name | LEI | Country | Subprocessors | With LEI |
| --- | --- | --- | --- | ---: | ---: |
| stripe.com | STRIPE PAYMENTS EUROPE, LIMITED | `549300DSKP4KJP52XY61` | IE | 46 | 26 |
| datadoghq.com | DATADOG, INC. | `549300F6JNO0KRPO1K63` | US | 16 | 13 |

| Fourth party | LEI | Providers using it | Share |
| --- | --- | --- | ---: |
| AMAZON WEB SERVICES, INC. | `2549000I2PRQGGIGCA75` | datadoghq.com, stripe.com | 100% |
| DATABRICKS, INC. | `984500FEDAC7FBD96273` | datadoghq.com, stripe.com | 100% |
| GOOGLE LLC | `7ZW8QJWVPR4P1J1KQY45` | datadoghq.com, stripe.com | 100% |
| MICROSOFT CORPORATION | `INR2EJN1ERAN0W5ZP974` | datadoghq.com, stripe.com | 100% |
| SALESFORCE, INC. | `RCGZFPDMRW58VJ54VR07` | datadoghq.com, stripe.com | 100% |

and wrote `dora-register/B_05.01.csv`, `dora-register/B_05.02.csv` and `dora-register/snapshot.json`.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `domains` | | ICT provider domains separated by commas, spaces or new lines. URLs work too. |
| `domains-file` | | A text or CSV file with one provider domain per line, in the first column. Lines starting with `#` are skipped. |
| `api-key` | | Your SpecStream API key, for every `B_05.02` row. Leave it empty for the free check. |
| `output-dir` | `dora-register` | Folder for `B_05.01.csv`, `B_05.02.csv` and `snapshot.json`. |
| `write-csv` | `true` | Write the two CSV files. |
| `baseline` | | The `snapshot.json` of an earlier run. The summary then lists every subprocessor added or removed since. |
| `fail-on-change` | `false` | Fail the step when a provider changed its subprocessors since the baseline. |
| `fail-on-error` | `false` | Fail the step when SpecStream does not answer or the free limit is reached. |

## Outputs

| Output | What it holds |
| --- | --- |
| `matched` | Providers with a published subprocessor list. |
| `subprocessor-links` | Rows written to `B_05.02`. |
| `shared-fourth-parties` | Subprocessors used by two or more of your providers. |
| `unmatched` | Providers with no tracked list, comma separated. |
| `changes` | Providers whose subprocessors changed since the baseline. |
| `changes-json` | The changes as JSON. |
| `snapshot` | Path of this run's `snapshot.json`, the baseline for the next run. |
| `b0501-csv`, `b0502-csv` | Paths of the CSV files. |
| `summary` | The Step Summary as Markdown. |

## Recipes

### Catch subprocessor changes every week

Keep the last snapshot in the repository. Each run compares against it, opens a failing check when a provider adds or drops a subprocessor, and commits the new snapshot.

```yaml
name: DORA fourth party watch
on:
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:
permissions:
  contents: write

jobs:
  dora:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - id: dora
        uses: Specstreamai/dora-subprocessor-check-action@v1
        with:
          domains-file: compliance/ict-providers.csv
          baseline: compliance/dora/snapshot.json
          output-dir: compliance/dora-new
      - name: Keep the new snapshot
        run: |
          mkdir -p compliance/dora
          cp compliance/dora-new/* compliance/dora/
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add compliance/dora
          git commit -m "DORA register: ${{ steps.dora.outputs.changes }} providers changed" || echo "No change"
          git push
```

### Keep the register files as an artifact

```yaml
      - uses: Specstreamai/dora-subprocessor-check-action@v1
        with:
          domains-file: compliance/ict-providers.csv
      - uses: actions/upload-artifact@v7
        with:
          name: dora-register
          path: dora-register/
```

### Every row, with an API key

```yaml
      - uses: Specstreamai/dora-subprocessor-check-action@v1
        with:
          domains-file: compliance/ict-providers.csv
          api-key: ${{ secrets.SPECSTREAM_API_KEY }}
```

## Free check and API key

Without a key the action calls SpecStream's free public endpoint: 25 providers per call, 10 calls a day per address. It returns every provider's LEI and subprocessor count, every fourth party two or more providers share, and up to 50 fourth parties in all, so a long list gets a `B_05.02` file with part of its rows and the summary says how many. GitHub's hosted runners share addresses, so on a busy day the free limit can be reached. The step then writes a warning with a sign up link and passes, unless `fail-on-error` is on.

With a key the action calls the [DORA API](https://specstream.ai/dora-api?utm_source=github_action&utm_medium=dora_subprocessor_check) once per provider and writes every row, with processing countries, service scope, source URL and the date it was read. It costs $0.05 per provider found. A provider with no tracked list costs nothing, and a rerun of the same workflow run is not charged again. New accounts get $2 of credit with no card.

1. [Sign up](https://specstream.ai/signup?src=github_action) and create a key under **Agents & API**.
2. Save it as a repository secret named `SPECSTREAM_API_KEY`.
3. Pass it as `api-key`.

The key is masked in logs and only sent to `api.specstream.ai`.

## Weekly alerts without a workflow

The [EU DORA Subprocessor Monitor](https://specstream.ai/v1/data/subprocessors/feeds/checkout?tier=dora_monitor&utm_source=github_action&utm_medium=dora_subprocessor_check) sends every subprocessor your ICT providers add or drop, dated with its source URL, as CSV and JSON each week: up to 100 providers for $199 a month, ready for your DORA Article 28(3) register.

## What the files hold

`B_05.01.csv`: one row per ICT provider, with `provider_domain`, `provider_legal_name`, `provider_lei`, `provider_country`, `ultimate_parent_lei`, `registration_status`, `subprocessors_count` and `subprocessors_with_lei`.

`B_05.02.csv`: one row per provider and subprocessor, with `subcontracting_rank`, `subprocessor_name`, `subprocessor_domain`, `subprocessor_lei`, `processing_countries`, `service_scope`, `source_url` and `last_verified_utc`. Cells that start like a spreadsheet formula are neutralized.

`snapshot.json`: each provider's subprocessors by name, for the next run's `baseline`.

## More from SpecStream

* [DORA Subprocessor Check](https://specstream.ai/tools/dora-subprocessor-check?utm_source=github_action&utm_medium=dora_subprocessor_check): the same check in your browser.
* [dora-roi-generator](https://github.com/Specstreamai/dora-roi-generator): a Python script for the same files from a vendor list.
* [Backlink and Authority Check](https://github.com/Specstreamai/open-backlink-check-action): the companion action for domain authority.

SpecStream is the live web data engine: search, extraction, structured data, signals and monitors from the live web, with a source for every value. [specstream.ai](https://specstream.ai/?utm_source=github_action&utm_medium=dora_subprocessor_check)

## Related data and plans

* Vendor due diligence: [DORA Register of Information template](https://specstream.ai/dora-register-of-information-template), [EU AI Act vendor inventory](https://specstream.ai/eu-ai-act-vendor-inventory) and the [Subprocessor Monitor](https://specstream.ai/subprocessor-monitor)
* Open samples with DOIs: [SaaS AI subprocessors and trust center graph 2026](https://zenodo.org/records/24809746) and [SaaS tech churn and vendor switching signals 2026](https://zenodo.org/records/24810779)
* API reference, quickstarts and the MCP server: [specstream.ai/docs](https://specstream.ai/docs)
* Every request ready to run in Postman: [SpecStream API collection](https://www.postman.com/specstream-9463290/specstream/collection/b1o0cmn/specstream-api)
* Ready datasets searched in plain words: [dataset finder](https://specstream.ai/tools/dataset-finder)
* Current offers: [specstream.ai/deals](https://specstream.ai/deals)
* Monthly plans: Starter $49, Growth $199 and Scale $499, each fee paid back as API credit; Enterprise from $2,500 a month. Every new account starts with $2 of credit, no card: [specstream.ai/pricing](https://specstream.ai/pricing)

## License

MIT
