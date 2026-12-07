# Tasks: MercadoPago Marketplace — Backend

Spec: `docs/specs/mercadopago-marketplace.spec.md`. Plan: `tasks/plan.md`.
Frontend tasks (Phase 4) live in `../dsw-frontend/tasks/todo.md`.

---

## Phase 1: Foundation

### Task B1: Prisma schema + migration + env scaffolding — DONE

**Description:** Add the OAuth connection fields to `User` and the new env vars this
feature needs, without touching any behavior yet.

**Acceptance criteria:**
- [x] `User` model has `mpUserId String? @unique`, `mpAccessToken String?`,
      `mpRefreshToken String?`, `mpTokenExpiresAt DateTime?`, `mpConnectedAt DateTime?`
- [x] Migration `add_mercadopago_oauth_fields` created and applies cleanly on a DB that
      already has seeded users (all new columns nullable — no backfill needed)
- [x] `.env.example` documents `MERCADOPAGO_CLIENT_ID`, `MERCADOPAGO_CLIENT_SECRET`,
      `MERCADOPAGO_OAUTH_REDIRECT_URI`, `MP_TOKEN_ENCRYPTION_KEY`

**Verification:**
- [x] `npx prisma migrate dev` refuses non-interactively — worked around with
      `prisma migrate diff --script` + hand-placed migration folder + `prisma migrate deploy`
      (applied to both `bookings` and `bookings_test`)
- [x] `npm test` — existing suite still green (nothing else changed yet)

**Note:** `MERCADOPAGO_CLIENT_ID`/`SECRET` in `.env` are still `REPLACE` placeholders — real
sandbox values need the manual dashboard setup (Phase 0) before Checkpoint 2's manual step.

**Dependencies:** None

**Files:**
- `prisma/schema.prisma`
- `prisma/migrations/<timestamp>_add_mercadopago_oauth_fields/migration.sql` (generated)
- `.env.example`

**Estimated scope:** S

---

### Task B2: Token encryption service — DONE

**Description:** A small module to encrypt/decrypt the OAuth tokens before they touch the
DB, using Node's built-in `crypto` (AES-256-GCM) and `MP_TOKEN_ENCRYPTION_KEY`.

**Acceptance criteria:**
- [x] `encrypt(plaintext)` / `decrypt(ciphertext)` round-trip correctly
- [x] Throws a clear error at startup if `MP_TOKEN_ENCRYPTION_KEY` is missing or the wrong
      length (fail fast, not a silent no-op)
- [x] Ciphertext format includes IV + auth tag (GCM) so it's safe to store as one string

**Verification:**
- [x] `npm test -- mp-token-crypto` — round-trip test + missing-key test pass
- [x] `npm run lint`

**Dependencies:** B1 (needs the env var documented)

**Files:**
- `src/services/mp-token-crypto.service.js`
- `src/__tests__/services/mp-token-crypto.service.test.js`

**Estimated scope:** S

---

### Task B3: `MercadoPagoService` OAuth primitives — DONE

**Description:** Add the three methods that talk to MercadoPago's OAuth endpoints, fully
unit-tested with the SDK/`fetch` mocked. Not wired to any route yet.

**Acceptance criteria:**
- [x] `buildAuthorizationUrl(userEmail)` returns MercadoPago's authorization URL with
      `client_id`, `redirect_uri`, `response_type=code`, and a `state` that encodes/signs
      the host's email (reuse `jsonwebtoken` — already a dependency — for a short-lived
      signed `state`, consistent with how the rest of the app signs tokens)
- [x] `exchangeCodeForToken(code)` calls `POST https://api.mercadopago.com/oauth/token`
      with `grant_type=authorization_code` and returns `{ userId, accessToken,
      refreshToken, expiresIn }`
- [x] `refreshAccessToken(user)` calls the same endpoint with `grant_type=refresh_token`,
      only when `user.mpTokenExpiresAt` is within a safety margin (e.g. 5 minutes) of now;
      returns the existing decrypted token unchanged otherwise
- [x] All three are unit-testable without hitting the network (mock the SDK's HTTP client)
- [x] Used the SDK's own `OAuth` client (`create`/`refresh`/`getAuthorizationURL`) instead
      of hand-rolled `fetch` calls — it exists in `mercadopago` v3 and matches how every
      other method in this file already delegates to the SDK

**Verification:**
- [x] `npm test -- mercadopago.service` (33/33 passing)
- [x] `npm run lint`

**Note:** also added `verifyOAuthState(state)` (not in the original task list) since
building and verifying the signed state belong together — B4's callback handler uses it.

**Dependencies:** B2 (uses the crypto service internally when persisting, though the
persistence itself happens in B4 — this task can return plaintext tokens and let B4 encrypt
before saving, whichever reads cleaner in the actual code)

**Files:**
- `src/services/mercadopago.service.js`
- `src/__tests__/services/mercadopago.service.test.js`

**Estimated scope:** M

---

## Checkpoint 1 — DONE
- [x] `npm run migrate:up` clean
- [x] `npm test` and `npm run lint` green (270/270)
- [x] No behavior change yet for any existing endpoint

---

## Phase 2: Host connect vertical slice

### Task B4: `connect` / `callback` / `status` endpoints — DONE

**Description:** Wire the OAuth primitives from B3 into real endpoints. A host can request
an authorization URL, get redirected back, and check their connection status.

**Acceptance criteria:**
- [x] `GET /api/mercadopago/connect` (auth required) → `{ url }` using
      `buildAuthorizationUrl(req.user.email)`
- [x] `GET /api/mercadopago/callback` (no auth — MP redirects the browser here) validates
      `state`, calls `exchangeCodeForToken`, persists `mpUserId`/encrypted
      `mpAccessToken`/`mpRefreshToken`/`mpTokenExpiresAt`/`mpConnectedAt` on the right
      `User`, then redirects (302) to `${FRONTEND_URL}/profile?mp=connected` on success or
      `${FRONTEND_URL}/profile?mp=error` on any failure (invalid state, exchange error)
- [x] `GET /api/mercadopago/status` (auth required) → `{ connected: boolean }` based on
      whether `mpAccessToken` is set
- [x] Routes registered in `src/routes/mercadopago.route.js`, controller separated into
      `src/controllers/mercadopago.controller.js` (matches the rest of the codebase's
      route→controller split, unlike today's route file which calls the service directly)

**Verification:**
- [x] `npm test -- mercadopago.controller` (15/15)
- [x] `npm test -- mercadopago.route` (part of the 15)
- [x] `npm run lint`

**Dependencies:** B3

**Files:**
- `src/controllers/mercadopago.controller.js` (new)
- `src/routes/mercadopago.route.js`
- `src/__tests__/controllers/mercadopago.controller.test.js` (new)
- `src/__tests__/routes/mercadopago.route.test.js`

**Estimated scope:** M

---

### Task B5: `disconnect` endpoint with active-bookings guard — DONE

**Description:** Let a host disconnect, but block it if doing so would strand a refund.

**Acceptance criteria:**
- [x] `DELETE /api/mercadopago/disconnect` (auth required) clears the host's `mp*` fields
      and returns 200 `{ message }` when there's no blocking booking
- [x] Returns 409 `{ message }` when the host has any `Booking` with `status = 'CONFIRMED'`
      and `startDate >= now()` (same rule `cancelBooking` uses to allow cancellation —
      see `bookings.controller.js:171`) — and does **not** touch the DB in that case
- [x] Query is scoped correctly to the host (`listing.userEmail`), not the guest

**Verification:**
- [x] `npm test -- mercadopago.controller` (extended the same file from B4)
- [x] `npm run lint`
- [x] Bonus: full connect→callback→status→disconnect(200)→reconnect→disconnect(409)
      integration test added (`src/__tests__/integration/mercadopago.integration.test.js`,
      6/6 passing) — covers Checkpoint 2's integration-test item early

**Dependencies:** B4

**Files:**
- `src/controllers/mercadopago.controller.js`
- `src/routes/mercadopago.route.js`
- `src/__tests__/controllers/mercadopago.controller.test.js`

**Estimated scope:** S

---

## Checkpoint 2 — DONE except the manual sandbox step
- [x] Integration test covering connect → callback (mocked exchange) → status → disconnect
      (both 200 and 409 paths) passes
- [x] Full `npm test` green (292/292), `npm run test-coverage` still meets the 80/90/95 floor
- [ ] **BLOCKED on you:** `MERCADOPAGO_CLIENT_ID`/`SECRET` in `.env` are still placeholders —
      hitting `/api/mercadopago/connect` for real needs the Phase 0 dashboard setup
      (marketplace application + Vendedor/Comprador/Integrador test accounts) done first.
      Code is ready for it; this step needs you, not more code.

---

## Phase 3: Marketplace payment slice

### Task B6: `createPreference` / `refundPayment` take host token + fee — DONE

**Description:** Stop using the single global `MERCADOPAGO_ACCESS_TOKEN` for payments.
Both methods now build their MercadoPago client per-call from a passed-in access token.

**Acceptance criteria:**
- [x] `createPreference({ ..., hostAccessToken, marketplaceFeeAmount })` builds a
      per-request `MercadoPagoConfig`/`Preference` with `hostAccessToken` and includes
      `marketplace_fee: marketplaceFeeAmount` in the request body
- [x] `refundPayment(paymentId, hostAccessToken)` builds its refund client the same way
- [x] Both throw a clear error if `hostAccessToken` is missing (fail fast, matches the
      existing FRONTEND_URL/BACKEND_URL validation style in this file)
- [x] All existing unit tests for these two methods updated to pass a token explicitly

**Verification:**
- [x] `npm test -- mercadopago.service` (37/37)
- [x] `npm run lint`

**Note:** kept the constructor's global `this.client` (from `MERCADOPAGO_ACCESS_TOKEN`) -
turns out it's still needed for the OAuth `create`/`refresh` calls (the SDK's `OAuth`
client sends `Authorization: Bearer ${config.accessToken}` even though `client_id`/
`client_secret` are also in the body). Only `createPreference`/`refundPayment`/the webhook
stopped using it, per B7's corrected design below.

**Dependencies:** B3 (reuses `refreshAccessToken`)

**Files:**
- `src/services/mercadopago.service.js`
- `src/__tests__/services/mercadopago.service.test.js`

**Estimated scope:** M

---

### Task B7: Wire `createBooking` / `cancelBooking` / webhook to the host's token — DONE

**Description:** The actual marketplace behavior: bookings pay into the host's account.

**Correction made during implementation (see the research note below):** the webhook
cannot resolve the host via `Payment.bookingId` because it doesn't know the booking until
*after* fetching the payment from MercadoPago - and fetching it already requires the
host's token. Fixed by using the `user_id` field MercadoPago includes directly in every
marketplace webhook notification body, looked up against `User.mpUserId`, **before** the
`paymentClient.get` call.

**Acceptance criteria:**
- [x] `createBooking` loads the listing's host (`listing.userEmail` → `User`, via
      `include: { user: true }` on the listing query), 422s with a clear message if the
      host has no `mpAccessToken`
- [x] Refreshes the host's token via `refreshAccessToken` before use if it's near expiry
- [x] Computes `marketplaceFeeAmount = Math.round(totalPrice * 0.10 * 100) / 100` (same
      rounding convention as `totalPrice` itself, `bookings.controller.js:531-532`)
- [x] Passes `hostAccessToken` + `marketplaceFeeAmount` into `createPreference`
- [x] `cancelBooking`'s refund call passes the listing host's (possibly refreshed)
      `mpAccessToken` into `refundPayment`
- [x] `processPaymentWebhook` resolves the correct host token via the webhook body's
      `user_id` → `User.mpUserId` lookup (added `resolveHostAccessTokenByMpUserId`) before
      calling `paymentClient.get`; acknowledges (200) and skips if no host is found

**Verification:**
- [x] `npm test -- bookings.controller` (42/42)
- [x] `npm test -- mercadopago.service` (webhook path, 37/37 total)
- [x] `npm run lint`
- [x] Fixed `bookings.integration.test.js`, which broke because its host was never
      connected to MercadoPago (pre-dates this feature) — now connects via a direct
      `prisma.user.update` with real encrypted tokens in `beforeAll`

**Dependencies:** B6

**Files:**
- `src/controllers/bookings.controller.js`
- `src/services/mercadopago.service.js`
- `src/__tests__/controllers/bookings.controller.test.js`
- `src/__tests__/services/mercadopago.service.test.js`

**Estimated scope:** M

---

### Task B8: `createListing` 403 gate — DONE

**Description:** A host can't publish a listing without a connected MercadoPago account.

**Acceptance criteria:**
- [x] `createListing` checks the host's `mpAccessToken` (fetched fresh from `User`, since
      `req.user` — the JWT payload — only carries `email`/`roles`, not DB columns) before
      the existing Zod validation; returns 403 `{ message: '...' }` if not connected
- [x] `updateListing` is **not** gated (per spec — the check is publish-time only,
      untouched)

**Verification:**
- [x] `npm test -- listings.controller` (36/36)
- [x] `npm run lint`

**Dependencies:** B4 (needs `mpAccessToken` to actually be populated by something)

**Files:**
- `src/controllers/listings.controller.js`
- `src/__tests__/controllers/listings.controller.test.js`

**Estimated scope:** S

---

## Checkpoint 3 — DONE
- [x] Full flow covered across unit/integration tests: connected host → `createListing`
      succeeds → `createBooking` produces a `createPreference` call with the host's token
      and the correct 10% fee (assert on call args in `bookings.controller.test.js`) →
      webhook resolves host via `user_id` and marks `Payment.status = APPROVED` /
      `Booking.status = CONFIRMED` → `cancelBooking` refunds with the host's token
- [x] `createListing` on a non-connected host returns 403 with a `message`
- [x] Full `npm test` green (298/298); `npm run test-coverage` still meets 80/90/95
      (97.58/88.14/97.36/97.83 overall)
- [ ] **Human checkpoint** — please review the diff before I start the frontend work

**Gap closure (post-review against the spec):**
- [x] Added `src/schemas/mercadopago.schema.js` (listed in the spec, was missing): `/callback`
      now Zod-validates `code`/`state` and redirects to `?mp=error` without calling the token
      exchange when the host denies access (`?error=access_denied`) or a param is missing
- [x] Integration test for the webhook leg the spec asks for: approved payment notification
      with the host's `user_id` → `Payment.status = APPROVED`, `Booking.status = CONFIRMED`
      (`bookings.integration.test.js`)
- [x] Full suite 301/301, coverage 97.59/88.24/97.36/97.84

---

## Phase 5: Polish & docs (after frontend Checkpoint 4)

### Task B9: Update `docs/api.md` and `docs/arquitectura.md` — DONE

**Acceptance criteria:**
- [x] `docs/api.md` documents the 4 new `mercadopago` endpoints (method, auth, request,
      response, error shapes) and the changed error shape for `createListing`'s 403
- [x] `docs/arquitectura.md`'s payment flow section describes the marketplace flow (host
      token + fee) instead of the single-account flow, plus a new "Conexión de
      MercadoPago" section for the OAuth flow
- [x] Also reconciled `docs/mercadopago-marketplace-plan.md` (the original architecture
      doc) — its "Decisiones pendientes" section is now "Decisiones (ya resueltas)", and
      its webhook note (which said "no changes needed") is corrected with the `user_id`
      resolution mechanism actually built

**Verification:** manual read-through, no code changes

**Dependencies:** B8, and Checkpoint 4 (frontend) done — so the docs describe what actually
shipped, not what was planned

**Files:** `docs/api.md`, `docs/arquitectura.md`

**Estimated scope:** S

---

### Task B10: `.env.example` / deployment template — DONE

**Acceptance criteria:**
- [x] `.env.example` (already touched in B1) is double-checked against the final env var
      names actually used in code
- [x] `.env.prod` template and `docs/deployment.md` mention the new required production
      vars (production `Client ID`/`Secret` for the same MercadoPago application, prod
      `MP_TOKEN_ENCRYPTION_KEY`)

**Verification:** manual read-through

**Dependencies:** B9

**Files:** `.env.example`, `.env.prod`, `docs/deployment.md`

**Estimated scope:** XS
