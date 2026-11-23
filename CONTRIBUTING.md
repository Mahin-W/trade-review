# Contributing

This repository controls software that can place **real orders on a real
brokerage account**. A change that looks cosmetic can move money. Please read
this before opening a pull request.

## The rule that matters most

**Claude must never gain execution capability.** Every tool exposed to the
model returns `canExecute: false`, and only an owner passkey approval can
submit an order. A PR that weakens this will be rejected regardless of how
useful it otherwise is.

Likewise, do not weaken a risk check to make a test pass. If a guard blocks
something it should allow, change the guard deliberately, explain why in the
PR, and add a test that pins the new behaviour.

## Before you open a PR

```bash
cd cloud-review
npm ci
cp wrangler.example.jsonc wrangler.jsonc   # never commit the real one
npm test
npm run test:runtime
npm run verify:release
```

All three must pass. CI runs the same commands plus a credential scan.

## What a good PR looks like

- **One concern.** A bug fix or one feature, not a mixture.
- **A test that fails before and passes after.** For a bug fix, the test
  should reproduce the bug.
- **Rationale for anything touching risk.** If you change a limit in
  `src/live-risk.mjs`, say what it was, what it becomes, and what new
  behaviour that permits.
- **No secrets, ever.** No API keys, account identifiers, Cloudflare account
  or database IDs, or personal endpoints. Use the placeholders.

## Things that will be sent back

- Lowering or removing a risk limit without explanation
- Deleting or loosening a test instead of fixing the code
- Anything that lets a proposal reach the broker without passkey approval
- Hard-coding a value that both the Worker and the browser rely on — those
  live in `public/review-contract.js` so the two cannot drift
- Committing `wrangler.jsonc` or `.env`

## Review

Every PR is reviewed before merge, and CI must be green. Expect questions
about risk-affecting changes. A change can be correct and still be declined if
the risk it introduces is not worth it for this account.

## Reporting a security issue

Do not open a public issue for anything that could expose credentials or
bypass approval. Use GitHub's private vulnerability reporting instead.
