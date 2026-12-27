# Architecture

## Overview

`gamba` is a browser client backed by a Cloudflare Worker and one SQLite-backed Durable Object per session. The browser is responsible for input, display and reconnect behavior. The server is the source of truth for the balance, round status, crash outcome, loans and settlement.

## Source layout

- `game.js` owns game state and handles the session, loans, new games and input.
- `round-flow.js` runs a round from press to settlement: start, hold, cash-out, status polling and recovery. It works on the state in `game.js` and keeps temporary start data in `pendingStart`.
- `loans.js` lists the loans the page offers. The server has its own copy, and a test compares the two.
- `round-clock.js` contains the small, pure calculations used to estimate server time and render the visible multiplier. It does not decide whether a cash-out succeeds; only the server does.
- `browser-storage.js` handles saving and restoring the guest session, the last revealed fairness seed, the commitment first seen and the client seed made for each game, the number of the last round played in it, and the result shown for each round. Storage failures do not replace the server as the source of truth.
- `api-client.js` handles authenticated HTTP requests, timeouts, idempotent retries and API errors; it reads the current session token through a small callback instead of owning game state.
- `dialogs.js` owns dialog text, opening/closing, errors and focus. It receives display values from the controller and does not make requests or change game state.
- `game-renderer.js` updates the DOM from supplied current state. It does not make network requests or decide game outcomes.
- `galaxy-background.js` paints the background.
- `fairness-client.js` retrieves paginated fairness history and verifies revealed commitments and completed rounds, including against the seeds, last round number and results saved during play. It reports results to `game.js`; it does not access the DOM.
- `fairness-records.js` checks fairness records for duplicates, missing rounds and results that don't fit their crash point. The page and `tools/verify-fairness.js` both use it.
- `backend/src/index.js` is the HTTP Worker entry point. It validates browser origins, authenticates session requests, forwards requests to the Durable Object and applies the CORS response headers.
- `backend/src/api-utils.js` owns the common JSON response, bounded JSON parsing and expected API error helpers.
- `backend/src/database-schema.js` contains table creation and indexes.
- `backend/src/session-stats.js` records settled-round statistics and reads the profile and leaderboard.
- `backend/src/game-rules.js` holds the named game constants and cash-out multiplier validation/calculation.
- `backend/src/seed-crypto.js` encrypts server seed records at rest and decrypts them only when required by round processing.
- `backend/src/game-session.js` contains the `GameSession` Durable Object, including SQLite transactions, round lifecycle, alarms and WebSocket settlement events. Transactions stay in the session layer so balance and round changes remain atomic.
- `backend/src/auth.js` signs and verifies session tokens.
- `backend/src/crypto-utils.js` contains small shared encoding and Web Crypto helpers.
- `backend/src/fairness.js` contains the crash-point formula used by the Worker.
- `backend/src/request-logging.js` emits structured operational error logs without logging request bodies or credentials.
- `tools/verify-fairness.js` independently checks an exported record set using Node's `node:crypto`, rather than importing the Worker crash formula.

## Rules to keep

1. **Only the server settles a round.** The client-supplied cash-out multiplier is a ceiling. The server's own time and committed crash point determine whether it succeeds and its maximum payout.
2. **Wallet changes and the corresponding round/response records stay in SQLite transactions.**
3. **Start, release, cash-out, loan, reset and end-game requests use idempotency keys.** A retry after a lost response doesn't deduct a second stake or issue a second loan.
4. **A new start is rejected while a round is running, and early-release intents are part of the round lifecycle.** A start checks for a running round and checks again inside its transaction. A release that arrives before its start has committed is recorded and applied by that start.
5. **Alarms and status requests may race with cash-out.** Each checks the round is still running and settles it with no `await` in between. An early release settles the round in the transaction that creates it.
6. **Fairness records do not reveal an active round's crash point.** Seed records and round history are retained because deleting them would weaken historical verification.
7. **The client clock is only a display estimate.** The server remains authoritative even if the browser clock, animation or network is delayed.

## Error diagnostics

Unexpected failures return `internal_error` with a request ID that also appears in the logs.

## Data retention

Historical rounds and seed commitments/reveals are not automatically pruned: they are part of the fairness audit trail. Old early-release intents are removed after their short hand-off window. The `round-start` response cache can be pruned after 30 days because the same response is also stored on the persistent round record and the unique round idempotency key remains available for replay lookup.

Sessions are never deleted.
