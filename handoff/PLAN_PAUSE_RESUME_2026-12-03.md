# Plan pause and resume locks the whole plan's door (2026-12-03)

Branch `claude/project-thread-446wsx`. Needs Builder sign-off before merge (touches the grant/revoke path and the sweep).

## What it does

- **Wix pauses a plan** (`orderPaused` → `payment.failed`): the paused plan's door rows go to `failed` with `failure_reason = 'plan_paused'`, kept for the resume. The Kisi user is suspended (`access_enabled=false`), nobody is deleted, no PII is purged. Every seat on that Couples / Family plan gets the same pause as its own job (`holder_pause.cascade`).
- **Wix resumes it** (`orderResumed` → `payment.recovered`): that plan's paused rows come back, the Kisi user is turned back on, and the seats are resumed the same way (`holder_resume.cascade`).
- **Per plan, not per person.** Kisi suspend is per user, so a member who still has another active plan keeps the door (rule 2); only the paused plan's rows are marked.
- **Ends while paused**: the usual removal (holder and seats).
- **Another plan ends while one is paused**: the Kisi account is kept (finalizeRevoke refuses with `plan_paused_remaining`) and the user is suspended, since nothing active is left.
- **A grant lands while paused** (another plan bought, or Wix shows the paused plan paying again): the user is turned back on.
- **Sweep backstop**: a member PAYING in Wix for a plan whose door (theirs or a seat's) is still paused gets the missed resume queued (`reconciliation.resume_repair`).

Kill switches (env, read per job / per sweep): `HOLDER_PAUSE_CASCADE=off`, `RECONCILE_RESUME_REPAIR=off`.

## What it does not do

- It does not treat a failed card in Wix (`orderUpdated` ACTIVE + FAILED) as a pause. That is still dropped as `plan.unpaid_order`; Wix's own grace period and cancel drive removal, unchanged.
- The sweep does not pause someone whose `orderPaused` webhook was missed (it holds DECLINED orders, as before).
- No Stripe connector, hidden Wix plans or website plan cards. Those are separate work.

## The manual step on HOG's Wix site (only after merge)

The site script must forward the two new events. HOG reports script v2.3.0 (operator_setup_state, last seen 2026-12-03). After the merge deploys, the Setup Guide shows v2.4.0 and marks HOG's install as out of date. To install: Wix Editor → Dev Mode → Backend → `events.js` → replace with the v2.4.0 snippet from the Setup Guide → Publish. The only change is two lines:

```js
export function wixPricingPlans_onOrderPaused(event)  { return _send('wixPricingPlans.orderPaused', event); }
export function wixPricingPlans_onOrderResumed(event) { return _send('wixPricingPlans.orderResumed', event); }
```

Until it is installed, nothing changes for HOG: no paused or resumed events arrive.

## Not verified

- No real Wix pause/resume has been sent. The event shape (`event.data.order` with `buyer.memberId`, `planId`, `_id`, status PAUSED / ACTIVE) is from the Wix Velo docs and parses through the existing double-wrapped order path. Confirm on a test site or with one member before relying on it.
- Whether Wix also fires `orderUpdated` on pause/resume. If it does: PAUSED is dropped as unpaid (harmless), and ACTIVE + PAID on resume is a normal grant, which now turns the user back on too.
