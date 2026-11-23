# iPhone cloud approval validation plan

**Superseded:** The user cannot use the Claude iOS app. They confirmed Safari
and Add to Home Screen work, and confirmed the the owner's Claude Pro account. Continue
with `2026-11-15-web-review-foundation.md`; the native-phone steps below are
retained as prior integration research, not the current execution plan.

> **For agentic workers:** Use executing-plans for this account integration;
> preserve the distinction between observed UI, documented capability, and
> actual delivery to the phone. Do not write code before identifying a native
> integration gap.

**Goal:** Validate cloud research and rapid explicit review on the user's
iPhone 17 Pro without Oracle or a laptop staying online.

**Architecture:** Claude runs scheduled research on its cloud infrastructure.
The native iOS app notifies the user and opens the relevant task. Alpaca's
hosted paper connector is tested separately before any live migration; an
independent managed gateway is required if native controls cannot enforce the
execution contract in the accompanying design.

**Tech stack:** Claude subscription, Cowork cloud, native Claude iOS app,
Alpaca hosted paper MCP. No API-key copying, added paid hosting, or live order
submission in this validation.

## Current evidence

- [x] Official docs confirm cloud schedules and phone completion/input alerts.
- [x] Browser UI exposes Scheduled and Permission mode; signed-in account is
  labeled the owner's Claude Pro. This is not yet confirmed as the intended account.
- [x] User accepted explicit review and identified personal iPhone 17 Pro.
- [ ] Confirm intended account; current pending question must be answered
  before account-specific changes or connecting financial data.
- [x] Browser model picker lists Opus 5.5; no model or permission setting was
  changed and no inference task was submitted.
- [ ] Verify phone has the same account and notifications enabled.
- [ ] Deliver and open a synthetic notification on that phone.
- [ ] Verify hosted paper connector compatibility and tool permissions.
- [ ] Demonstrate paper order approval, rejection, expiration, and duplicates.
- [ ] Verify enforceable no-borrowing, no-short, limits, reservations, recovery,
  and existing-position protection before planning live cutover.

## 1. Prepare the iPhone

Use the latest official Claude app and the confirmed account. In iPhone
Settings > Notifications > Claude, enable Allow Notifications, Lock Screen,
and Banners. Keep these alerts out of Scheduled Summary and allow Claude in
any Focus active during review hours. Preview privacy is the user's choice;
view the full proposal in the authenticated app before approval.

Expected evidence: the user confirms a test alert arrived on the iPhone and
opened the correct task. Do not infer this from a completed cloud task.

The optional Open Claude Lock Screen control opens the app, not a trade
approval panel. Do not present it as a custom trading widget.

## 2. Test cloud notification without broker access

After confirming the account, select Opus and Manual permission mode in a new
task. Do not add any brokerage or unrelated connectors. Submit this exact
synthetic task:

```text
This is a notification and review test only. Do not use connectors, browse,
read files, send email, create schedules, or place any orders. Do not access
financial accounts. No trade is proposed or authorized.

Please ask me this single question and wait for my answer:
"iPhone notification test: did this request reach your phone?"
Offer the answers "Received" and "Not received" if supported.
After my answer, reply "Notification test complete. No trade was made."
```

Observe whether the cloud session requests input. Ask the user to interact
with the alert on their phone. Record what was actually available: open task,
reply buttons inside task, notification actions, or no alert. An undocumented
lock-screen Approve button is not assumed.

## 3. Inspect hosted paper connector before authorizing

Use the official paper endpoint `https://paper-api.alpaca.markets/mcp` only.
Inspect Claude's custom connector flow and OAuth client requirements before
granting access. Present the actual permissions and account to the user at
the grant step. Do not reuse another client's registered OAuth identity or
paste a live API secret into chat.

If compatibility fails, record the actual failure. Do not silently substitute
a live endpoint or a local MCP requiring an always-on Mac. Set every mutating
tool to Needs approval and use Manual mode. Read-only account/positions/open
orders and a current quote are the first connection checks.

## 4. Paper review acceptance criteria

Use synthetic, explicitly paper-labeled proposals. Each review must show the
symbol, buy/sell action, exact quantity or maximum dollars, limit price,
regular-session DAY time-in-force, rationale, material downside, expected cash
after execution, and 15-minute review expiry. Do not ask for blanket approval.

Verify all of the following before calling native integration suitable:

1. Decline submits no order; silence submits no order; late approval cannot
   submit an expired proposal. A text instruction alone does not prove expiry
   enforcement.
2. Approval is bound to the displayed account and unchanged order parameters.
   Tool approval that does not display sufficient information fails this test.
3. Repeated taps or an uncertain tool response do not create duplicate orders.
   Reconcile broker order IDs before retrying; tool success is not a fill.
4. Recheck real available cash and pending buys immediately before execution;
   reject borrowing/shorts and trades outside reviewed prices. Test broker
   enforcement separately from prompt compliance.
5. A scheduled task can reach the review step, notify the phone, and resume.
   If not, use schedule-to-research followed by an active interactive review.
6. A failed notification or quota limit leaves execution disabled. Broker-side
   protections do not rely on a successful research run.

Use mocks or paper mode for failure tests, never the user's live funds. No
backtest or pass result has been obtained by writing these criteria.

## 5. Decision after validation

If native controls pass the execution contract, document the observed tool
permissions and broker controls and prepare a deliberate live cutover. If
they fail, implement the missing enforcement in a managed gateway with durable
proposal/order state and authenticated review. Hosting costs and provider
account access must be established before deploying that alternative.

Do not stop or delete Oracle while existing positions or orders still depend
on it. Reconcile live broker state and transfer protection before disabling
the old writer. Never run two discretionary order writers during cutover.

## Sources

- [Claude cloud and mobile](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile)
- [Claude scheduling](https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork)
- [Claude permission controls](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork)
- [Alpaca hosted MCP](https://docs.alpaca.markets/us/docs/agentic)
- [Apple notifications](https://support.apple.com/en-us/108781)
- [Open Claude iOS control](https://support.claude.com/en/articles/10302511-access-claude-for-ios-on-your-lock-screen-control-center-and-action-button)
