# Implementation Plan: MercadoPago Marketplace (Split Payments)

Covers both repos. Specs: `docs/specs/mercadopago-marketplace.spec.md` (this repo) and
`../dsw-frontend/docs/specs/mercadopago-marketplace.spec.md`. Backend-only tasks live in
`tasks/todo.md` here; frontend tasks live in `../dsw-frontend/tasks/todo.md` and are only
summarized below (Phase 4) since they depend on this repo's contract being stable first.

## Overview

Each host connects their own MercadoPago account via OAuth; bookings pay into the host's
account with a 10% `marketplace_fee` going to the platform. Backend work is the critical
path — nothing on the frontend can be built against a moving contract, so Phases 1-3 (this
repo) must land and be checkpointed before Phase 4 (frontend) starts.

## Human prerequisite (Phase 0 — not agent work)

Before Phase 3's checkpoint (and definitely before Phase 5), **you** need to do the manual
MercadoPago dashboard setup described in `docs/mercadopago-marketplace-plan.md` §0:
1. Create the Application under your real account, type **Marketplace**, get
   `Client ID`/`Client Secret` (test credentials).
2. Under that application, create the 3 test accounts: **Vendedor**, **Comprador**,
   **Integrador**.
3. Have an `ngrok` (or similar) tunnel ready for `BACKEND_URL`/`MERCADOPAGO_OAUTH_REDIRECT_URI`,
   same as already required for the webhook.

Code in Phases 1-2 can be built and unit-tested without this (everything's mocked), but
Phase 3's checkpoint and Phase 5 both need real sandbox credentials.

## Architecture Decisions

(carried over from the spec, restated here because they drive task order)
- On-demand token refresh (no cron) → refresh call sits inline in `createBooking`/
  `refundPayment`, not a separate scheduled job.
- Tokens encrypted with Node's `crypto` (AES-256-GCM), key in `MP_TOKEN_ENCRYPTION_KEY`.
- `createListing` is the enforcement point for "must be connected" — not `createBooking`.
- Disconnect-guard rule (resolves the spec's open question): block `disconnect` if the host
  has any `Booking` with `status = 'CONFIRMED'` and `startDate >= now()` — the same
  "hasn't started yet" condition `cancelBooking` already uses to allow cancellation
  (`bookings.controller.js:171`). Reusing an existing rule instead of inventing a new
  "cancellation window" concept.

## Task List

### Phase 1: Foundation (schema + crypto + OAuth primitives) — DONE

- [x] **B1** — Prisma schema + migration + env scaffolding
- [x] **B2** — Token encryption service
- [x] **B3** — `MercadoPagoService` OAuth primitives

### Checkpoint 1: Foundation — DONE
- [x] `npm run migrate:up` applies cleanly on a fresh dev DB
- [x] `npm test` and `npm run lint` pass (existing suite untouched/green)
- [x] `mp-token-crypto.service.js` round-trips a token correctly (unit test)
- [x] No route/controller wired yet — nothing user-facing changed

### Phase 2: Host connect vertical slice — DONE

- [x] **B4** — `GET /connect`, `GET /callback`, `GET /status`
- [x] **B5** — `DELETE /disconnect` with the active-bookings guard

### Checkpoint 2: Connect flow works end-to-end (mocked MP) — code DONE, manual step BLOCKED
- [x] Integration test: connect → (mocked) callback persists encrypted tokens → status
      reflects `connected: true` → disconnect returns 409 with an active `CONFIRMED`
      booking, 200 without one
- [x] `npm test` full suite green, coverage floor untouched
- [ ] **BLOCKED on you:** hit `/api/mercadopago/connect` with real sandbox credentials —
      needs the Phase 0 dashboard setup first

### Phase 3: Marketplace payment slice — DONE

- [x] **B6** — `createPreference`/`refundPayment` take `accessToken` + `marketplace_fee`
- [x] **B7** — `createBooking`/`cancelBooking`/webhook wiring (host resolution via the
      webhook's `user_id`, fee calc, refresh) — see the correction note in
      `tasks/todo.md`'s B7 entry
- [x] **B8** — `createListing` 403 gate

### Checkpoint 3: Full backend flow, still mocked SDK — DONE
- [x] Integration test: connected host → `createListing` succeeds → `createBooking`
      produces a preference call with the host's token and `marketplace_fee` = 10% of
      `totalPrice` (assert on the mocked SDK call args) → webhook marks it `APPROVED` →
      `cancelBooking` refunds using the host's token
- [x] `createListing` on a **non-connected** host returns 403 `{ message }`
- [x] `npm test` full suite green (298/298); `npm run test-coverage` still meets the
      80/90/95 floor (97.58/88.14/97.36/97.83 overall)
- [x] ~~Human checkpoint~~ — skipped per explicit instruction to run through the whole plan
      without stopping; diff is there to review whenever convenient

### Phase 4: Frontend (tracked in `../dsw-frontend/tasks/todo.md` — summarized here) — DONE

- [x] **F1** — `api.js`: `connectMercadoPago`/`getMercadoPagoStatus`/`disconnectMercadoPago`
- [x] **F2** — `/profile` "Cobros" card + `?mp=connected|error` handling
- [x] **F3** — `/publish` gating banner

### Checkpoint 4: Cross-repo E2E on sandbox — BLOCKED on you (Phase 0)
- [ ] Run backend locally with sandbox credentials + `ngrok` tunnel, frontend pointed at it
- [ ] Log in as **Vendedor** test account, connect via the real `/profile` UI
- [ ] Log in as **Comprador** test account, book the Vendedor's listing, pay with a test card
- [ ] Confirm in the MercadoPago sandbox dashboard: 90% landed in Vendedor, 10% in Integrador
- [ ] Cancel the booking as either party, confirm the refund lands back with the guest

All code for this checkpoint is written and unit/integration-tested with mocks; what's
missing is exclusively the real MercadoPago dashboard setup (Phase 0), which only you can
do (it needs your MercadoPago login).

### Phase 5: Polish & docs — DONE
- [x] **B9** — Update `docs/api.md` and `docs/arquitectura.md` with the new endpoints/flow
- [x] **B10** — Update `.env.example` and `docs/deployment.md`/`.env.prod` template with the
      new required vars

### Checkpoint 5: Done (code) — sandbox verification still pending
- [x] All Success Criteria in both specs are met (the ones testable without a real
      MercadoPago sandbox — end-to-end sandbox verification is Checkpoint 4's blocked item)
- [x] `docs/mercadopago-marketplace-plan.md` (the original architecture doc) reconciled with
      what was actually built (webhook host-resolution mechanism, resolved decisions)

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Refactoring `createPreference`/`refundPayment` signatures breaks every existing caller/test | High | B6 updates all call sites in the same task, runs full suite before moving to B7 |
| Coverage floor (80/90/95) slips as new files land | Med | Write tests in the same task as the code, not deferred to a "testing" phase |
| OAuth `redirect_uri` mismatch between MP app config and `MERCADOPAGO_OAUTH_REDIRECT_URI` | Med | Use the same `ngrok`/tunnel pattern already working for the webhook; verify in Checkpoint 2's manual step before Phase 3 |
| Lost/rotated `MP_TOKEN_ENCRYPTION_KEY` bricks all connected hosts | High | Document the key like `JWT_SECRET` (never rotate without a re-connect migration plan); decrypt failures surface as "host must reconnect", not a 500 |
| `marketplace_fee` rounding mismatch vs `totalPrice` rounding | Low | Reuse the exact `Math.round(...* 100) / 100` pattern already in `bookings.controller.js:531-532`; unit-test a few odd totals (e.g. totals ending in .005) |
| Frontend built against backend contract that later changes | High | Checkpoint 3 is a hard gate — Phase 4 does not start until Phase 3's contract is tested and stable |

## Open Questions

None blocking Phase 1. The disconnect-guard rule is resolved above (Architecture Decisions).
