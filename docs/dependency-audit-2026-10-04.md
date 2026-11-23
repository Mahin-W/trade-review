# Local dependency security audit — 4 October 2026

**Six installed packages were upgraded to verified patched releases.** The original OSV inventory query matched **11 distinct GitHub-reviewed advisories** across those packages. PYSEC records were aliases of those same issues, not additional vulnerabilities. A fresh OSV query at **2026-10-04 15:44:47 UTC** checked all **71 installed distributions** and returned **zero advisory matches**. `pip check` reported **“No broken requirements found.”**

These changes affect this repository's local `.venv` and dependency requirements. No remote server packages, services, orders or global Python installations were changed. The remote deployment therefore has **not** received these dependency fixes through this work.

## Exact changes and applicability

| Package | Installed before | Installed after / verified fixed release | Advisory and applicability |
|---|---|---|---|
| anyio | 4.14.1 | 4.14.2 | Three issues: [supplementary process groups](https://github.com/agronholm/anyio/security/advisories/GHSA-3w57-8xmc-8v26), [process-worker stderr deadlock](https://github.com/agronholm/anyio/security/advisories/GHSA-5p39-cfhj-2xmp), and [internationalized-hostname TLS verification](https://github.com/agronholm/anyio/security/advisories/GHSA-82r6-8w77-94w6). AnyIO is used transitively by the HTTP/client ecosystem. No direct project use of the affected subprocess helpers was found; runtime reachability of every transitive path was not proven. |
| h2 | 4.3.0 | 4.4.1 | [Duplicate Host-header handling](https://github.com/python-hyper/h2/security/advisories/GHSA-6hr6-w5qg-qmwg) can affect consumers translating HTTP/2 requests to HTTP/1.1. The project's principal role is a client, and no HTTP/2 gateway was identified. Presence does not establish exploitation, but the library was patched. |
| pip | 26.1.2 | 26.2 | [Doubly encoded index package URLs](https://github.com/advisories/GHSA-qwm4-qh6w-59xr) can cause unsafe file placement when using a malicious package index. This is installer exposure, not a trading signal defect. The update used explicit official PyPI and binary wheels. |
| setuptools | 82.0.1 | 83.0.0 | [Unicode normalization in source-distribution exclusions](https://github.com/pypa/setuptools/security/advisories/GHSA-h35f-9h28-mq5c) can unintentionally include files when building distributions on macOS filesystems. Relevant to packaging on this Mac; no evidence of a past disclosure was established. |
| soupsieve | 2.8.4 | 2.9 | Two selector parsing denial-of-service issues: [identifier/value patterns](https://github.com/facelessuser/soupsieve/security/advisories/GHSA-gjv8-xp57-g29c) and [whitespace/comment trimming](https://github.com/facelessuser/soupsieve/security/advisories/GHSA-j934-xhv5-fg8f). These require attacker-controlled CSS selectors; parsing attacker-controlled HTML alone is not the stated trigger. No direct project-controlled dynamic selector path was identified. |
| urllib3 | 2.7.0 | 2.8.0 | Three networking issues: [HTTPS-proxy TLS settings](https://github.com/urllib3/urllib3/security/advisories/GHSA-8988-9cw3-xx77), [chunked Deflate streaming loop](https://github.com/urllib3/urllib3/security/advisories/GHSA-gh4c-6fx4-qh6g), and [unbounded chunk-size fields](https://github.com/urllib3/urllib3/security/advisories/GHSA-vxq7-64xx-v4gw). urllib3 backs Requests, so malicious remote response handling is relevant. Exact exploitability depends on the network/stream/proxy configuration. |

The fixed versions were obtained from each advisory's affected-range events and checked against published PyPI wheel availability through a successful resolver dry-run. No patches or versions were inferred from advisory identifiers alone. Full OSV records, including CVE/PYSEC aliases and upstream references, are preserved in [dependency_advisory_details.json](../research_results/dependency_advisory_details.json).

`requirements.txt` now prevents resolution below the six verified security floors. Upper bounds keep those packages within the tested major-version families; this is not a full dependency lockfile. Exact wheels and hashes used for this installation are recorded in [dependency_upgrade_install.json](../research_results/dependency_upgrade_install.json).

## Verification and evidence

- [Original inventory findings](../research_results/dependency_advisories.json): six affected packages, eleven distinct GHSA issues.
- [Dry-run plan](../research_results/dependency_upgrade_plan.json) and [actual installation report](../research_results/dependency_upgrade_install.json): precisely the six requested packages changed.
- [Post-upgrade inventory](../research_results/dependency_installed_after.json): all 71 distributions and versions.
- [Post-upgrade OSV result](../research_results/dependency_advisories_after.json): zero current matches.
- Local `.venv/bin/python -m pip check`: passed. The harmless pip-cache permission warning did not affect the compatibility result.
- Application regression validation is handled by the parent audit after the installation-complete notification; this dependency report does not independently assert its result.

Exact installation command:

```sh
.venv/bin/python -m pip install --only-binary=:all: \
  --index-url https://pypi.org/simple \
  --report research_results/dependency_upgrade_install.json \
  'anyio==4.14.2' 'h2==4.4.1' 'pip==26.2.0' \
  'setuptools==83.0.0' 'soupsieve==2.9.0' 'urllib3==2.8.0'
.venv/bin/python -m pip check
.venv/bin/python research_results/dependency_recheck.py
```

The recheck sends only installed distribution names/versions to the public OSV API. It does not send repository files or credentials. Re-running it refreshes the `dependency_*_after.json` evidence files.

## Remaining limits

Zero known advisory matches is not proof that the application or dependencies are secure. The scan covers published OSV package/version records, not undisclosed issues, operating-system libraries, remote environments, credentials, application logic, install-time compromise or a full dynamic exploitability analysis. The inventory contains both runtime packages and local installer/build tooling. Future dependency resolution can differ because most project requirements remain ranges; repeat the inventory/advisory scan for every deployment environment and after changes.

The frozen strategy research code, parameters, input datasets and metric artifacts were not modified by this dependency work.
