# TraderMonty-derived research skill

This directory contains a locally prepared, text-only custom skill for Claude web. It adapts the public-source news workflow and company fundamental-research structure from `tradermonty/claude-trading-skills` at commit `eeb5fd31bbc58933bfecd71025b7c30b20d27cf0`. It is a derivative package, not the full upstream library, an official TraderMonty release, or a tested trading strategy.

The alternate ZIP is prepared locally; the consolidated native version is **installed and enabled** in Claude as recorded below. The skill does not connect a service, access a brokerage account, or place orders. No API keys or executable files are included. The upstream MIT license is retained verbatim.

## Deliverables

- `trade-review-market-research.zip`: the uploadable archive, with a single `trade-review-market-research/` root folder.
- `trade-review-market-research/`: its reviewable Markdown/JSON source files.
- `TASK_PROMPT_ADDENDUM.md`: exact text to append to the existing task after reviewing it; it adds research methods and no action authority.
- `ARCHIVE_MANIFEST.json`: exact archived paths, byte lengths, SHA-256 hashes, archive hash, and structural checks.

## Deployment by the account owner

Anthropic's current instructions describe **Customize > Skills > + > Create skill > Upload a skill**, then uploading a ZIP containing one named skill folder. If those controls are unavailable, the account or organization may not permit custom skills. Check the current official instructions before changing capabilities: [Use skills in Claude](https://support.claude.com/en/articles/12512180-use-skills-in-claude) and [How to create custom skills](https://support.claude.com/en/articles/12512198-how-to-create-custom-skills). These pages were checked during preparation on 2026-11-16; UI details may change.

1. Read the extracted `SKILL.md`, both reference files, and `PROVENANCE.json`. Compare the ZIP hash and contents against `ARCHIVE_MANIFEST.json` if transferring the package.
2. In your own Claude account, upload `trade-review-market-research.zip` using the custom-skill upload control and verify its displayed name. Do not upload the parent integration directory or the upstream repository.
3. Enable only this reviewed skill for the intended research workflow. This package does not authorize broader capabilities or another connector. Claude's platform may require its code-execution capability for skills generally; this package itself contains no executable code and instructs the research workflow not to execute code.
4. If you choose to amend the existing task, append the exact text from `TASK_PROMPT_ADDENDUM.md`, preserving its existing schedule, output destination, tool permissions, and approvals. Merely uploading the skill does not prove that an existing scheduled task will use it.
5. Preview a research-only run and confirm the skill was loaded, primary sources were actually opened, dates and uncertainties are visible, the report follows its task budget (morning400 words/five sources; hourly400 words/seven sources), and zero to three candidates are supported. Inspect any draft destination only if it was separately authorized. Do not treat a successful upload or sensible-looking answer as proof of decision quality.

No installation or live Claude run was performed during package creation. The included validation checks file integrity and the archive structure; it does not establish future model behavior or profitability.

## Adaptation choices

Retained ideas: prioritize material news over headline volume; prefer official evidence; separate observation from interpretation; examine business quality, balance sheet, cash flows, and valuation context; compare competing theses and disclose risks.

Changed or excluded: numeric news scoring, static market-reaction statistics, causal market narratives, claims that web search provides real-time prices, generic ratio thresholds, technical trading signals, hypothetical confidence, forecasts and price targets, trade ratings, portfolio allocations, execution advice, nonpermitted instruments, scripts, dependencies, and API integrations. Fund-specific checks were added for eligible unleveraged ETFs. The existing concise report contract and draft-only authority boundary are explicit.

## Installed in Claude

The reviewed method is installed and enabled as a single Markdown skill through
Claude's native Create a skill editor. Automated ZIP upload required additional
browser file permission, so no permission was expanded. The native version
consolidates the two reference documents into its instructions.

- Skill: https://claude.ai/customize/skills/yours/id/skill_01JEmXDALQ9ktPXzoxDnk2Sa
- Exact exported native contents: `INSTALLED-SKILL.md` and `INSTALLED-v1.zip`.
- The export has only `.claude-plugin/plugin.json` and the skill Markdown.
- Hashes and verification status: `INSTALLED.json`.
- Scheduled Opus research task instructions now explicitly invoke this skill.
  The November 16 run started at 10:06 AM ET and completed. Its Used in this
  session panel lists `trade-review-market-research`. This confirms invocation,
  not the accuracy of every report claim, phone delivery or trading performance.
- The separately packaged ZIP remains an alternative distribution; its byte hash
  differs from Claude's native consolidated export. Neither contains scripts.

## Reliability revision prepared locally

`REVISED-NATIVE-SKILL.md` is the replacement for the native editor. It scopes the skill to public research, preserves separate private-drafting authority, and applies the smaller task budgets. It has not been saved to Claude by the packaging step. `INSTALLED-SKILL.md`, `INSTALLED-v1.zip`, and `INSTALLED.json` retain the original installation evidence. The alternative upload ZIP and its manifest now match the revised package source.

## The packaged skill states a budget it no longer governs

The packaged `trade-review-market-research/SKILL.md` is byte-pinned in `ARCHIVE_MANIFEST.json`
to the copy published at `skill_01JEmXDALQ9ktPXzoxDnk2Sa`, so it is left exactly as installed.
It still states an hourly budget of 200 words/three sources/two searches/three opens.

That text does not govern the scheduled runs and never did: each task prompt ends its TOOLS
line with "this profile/budget prevails", and the generated prompts carry the real budget.
The packaged numbers only become wrong-and-live if the skill is republished without them.
Republishing it is the step that would fix the record; until then this note is the record.
