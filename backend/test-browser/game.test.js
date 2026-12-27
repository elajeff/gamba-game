import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../../", import.meta.url));
const origin = "http://localhost:5500";
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

function initialState() {
  return { balance: 888, roundNumber: 0, gameOver: false, waitingForLoan: false,
    clientSeed: "test-client-seed", activeLoans: [], loansTaken: {}, loansRepaid: {}, history: [] };
}

async function openGame(t, options = {}) {
  const page = await browser.newPage();
  t.after(async () => {
    server.gate?.resolve();
    server.replayGate?.resolve();
    server.cashoutGate?.resolve();
    await page.close();
  });
  const server = {
    state: { ...initialState(), ...options.state }, round: null,
    commitment: "a".repeat(64),    startKeys: [], cashoutKeys: [], clientSeeds: [], records: [], resets: 0, sessionRequests: 0, stateGate: null,
    gate: options.holdStart ? Promise.withResolvers() : null,
    replayGate: options.holdReplay ? Promise.withResolvers() : null,
    cashoutGate: options.holdCashout ? Promise.withResolvers() : null,
    cashoutStarted: Promise.withResolvers(),
    events: Promise.withResolvers(),
    replaying: Promise.withResolvers(),
    started: Promise.withResolvers()
  };
  server.snapshot = () => ({ state: { ...server.state, activeRound: server.round },
    serverTime: Date.now(), commitment: server.commitment, epoch: 1 });
  server.settle = () => {
    const round = server.round;
    const roundNumber = server.state.roundNumber + 1;
    const multiplier = options.cashoutMultiplier ?? 1;
    const payout = Math.floor(round.stake * Math.round(multiplier * 100) / 100);
    const item = { round: roundNumber, roundId: round.id, stake: round.stake, payout,
      multiplier, net: payout - round.stake, result: "CASHED OUT", repayments: [], at: Date.now() };
    server.state = { ...server.state, balance: server.state.balance + item.payout,
      roundNumber, history: [...server.state.history, item] };
    server.round = null;
    return { result: "cashed_out", roundId: round.id, payout, multiplier,
      net: item.net, historyItem: item, state: server.state, serverTime: Date.now() };
  };
  await page.routeWebSocket("**/api/round/events", socket => options.dropEvents ? socket.close() : server.events.resolve(socket));
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) {
      const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };
      const body = await readFile(resolve(root, name));
      return route.fulfill({ body, contentType: types[extname(name)] });
    }
    const reply = (json, status = 200) => route.fulfill({ json, status,
      headers: { "access-control-allow-origin": origin } });
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
      "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST",
      "access-control-allow-headers": "content-type, authorization, idempotency-key"
    } });
    if (url.pathname === "/api/session" && ++server.sessionRequests === 1 && options.failFirstSession) return reply({ error: "test_unavailable" }, 503);
    if (url.pathname === "/api/session") return reply({ ...server.snapshot(), token: "test-token", sessionId: "test-session" }, 201);
    if (url.pathname === "/api/state") {
      const snapshot = server.snapshot();
      if (server.stateGate) await server.stateGate.promise;
      return reply(snapshot);
    }
    if (url.pathname === "/api/fairness") return reply({ totalSeeds: 1, totalRounds: server.records.length, rounds: server.records,
      seeds: [{ epoch: 1, commitment: server.commitment, revealed_seed: null }] });
    if (url.pathname === "/api/client-seed") {
      server.clientSeeds.push(request.postDataJSON().clientSeed);
      if (options.failFirstClientSeed && server.clientSeeds.length === 1) return reply({ error: "test_unavailable" }, 503);
      server.state.clientSeed = server.clientSeeds.at(-1);
      return reply({});
    }
    if (url.pathname === "/api/game/reset") {
      server.resets += 1;
      server.state = { ...initialState(), clientSeed: null };
      return reply({ ...server.snapshot(), revealed: { epoch: 1, serverSeed: "b".repeat(64), commitment: server.commitment } });
    }
    if (url.pathname === "/api/round/start") {
      server.startKeys.push(request.headers()["idempotency-key"]);
      if (!server.round) {
        server.round = { id: `test-round-${server.state.roundNumber + 1}`, nonce: server.state.roundNumber + 1, epoch: 1,
          stake: request.postDataJSON().stake, startedAt: Date.now() };
        server.state.balance -= server.round.stake;
      }
      const response = { round: { ...server.round }, state: { ...server.state }, serverTime: Date.now() };
      server.started.resolve();
      if (options.failFirstStart && server.startKeys.length === 1) return reply({ error: "test_unavailable" }, 503);
      if (server.startKeys.length === 2) {
        server.replaying.resolve();
        if (server.replayGate) await server.replayGate.promise;
      }
      if (server.gate) await server.gate.promise;
      if (server.earlyRelease) return reply({ round: response.round, ...server.settle() });
      return reply(response);
    }
    if (url.pathname === "/api/round/release-intent") {
      server.earlyRelease = true;
      return reply({ releaseMode: "queued" });
    }
    if (url.pathname === "/api/round/cashout") {
      server.cashoutKeys.push(request.headers()["idempotency-key"]);
      if (options.failFirstCashout && server.cashoutKeys.length === 1) return reply({ error: "test_unavailable" }, 503);
      const result = server.settle();
      server.cashoutStarted.resolve(result);
      if (server.cashoutGate) await server.cashoutGate.promise;
      return reply(result);
    }
    if (url.pathname === "/api/round/status" && options.failStatus) return reply({ error: "test_unavailable" }, 503);
    if (url.pathname === "/api/round/status") return reply({ status: "running", round: server.round, multiplier: 1, serverTime: Date.now() });
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  await page.goto(origin);
  await page.waitForFunction(() => !document.querySelector("#verify-fairness-button").disabled);
  return { page, server };
}

async function pressHold(page) {
  await page.locator("#hold-button").focus();
  await page.keyboard.down("Space");
}

async function expectSettled(page) {
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "CASHED OUT");
  assert.equal(await page.locator("#balance").textContent(), "888");
}

test("release during startup settles once without a second cash-out", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t, { holdStart: true });
  await pressHold(page);
  await server.started.promise;
  const released = page.waitForResponse("**/api/round/release-intent");
  await page.keyboard.up("Space");
  await released;
  server.gate.resolve();
  await expectSettled(page);
  assert.equal(server.cashoutKeys.length, 0);
});

test("an uncertain start reuses its key and recovers the same round", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t, { failFirstStart: true });
  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#hold-button-title").textContent === "RELEASE TO CASH OUT");
  await page.keyboard.up("Space");
  await expectSettled(page);
  assert.equal(server.startKeys.length, 2);
  assert.equal(new Set(server.startKeys).size, 1);
});

test("loan dialogs keep background controls inert and Escape returns to the decision", { timeout: 15000 }, async t => {
  const { page } = await openGame(t, { state: { balance: 0, waitingForLoan: true } });
  await page.locator("#bank-loan-button").click();
  await page.locator(".brand").evaluate(link => link.focus());
  assert.equal(await page.evaluate(() => document.activeElement.closest("#loan-modal") !== null), true);
  await page.locator("#loan-close-button").click();
  await page.locator("#bank-loan-button").click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#loan-modal").evaluate(dialog => dialog.open), false);
  assert.equal(await page.locator("#bankrupt-modal").evaluate(dialog => dialog.matches(":modal")), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), "bank-loan-button");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#bankrupt-modal").evaluate(dialog => dialog.matches(":modal")), true);
});

test("a new game can be started with gold left, after confirming", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t, { state: { balance: 1200 } });
  await page.locator("#open-new-game-button").click();
  await page.keyboard.press("Escape");
  await page.locator("#open-new-game-button").click();
  await page.locator("#newgame-cancel-button").click();
  assert.equal(server.resets, 0);

  await page.locator("#open-new-game-button").click();
  await page.locator("#newgame-confirm-button").click();
  await page.waitForFunction(() => document.querySelector("#balance").textContent === "888");
  assert.equal(server.resets, 1);
  assert.equal(await page.locator("#newgame-modal").evaluate(dialog => dialog.open), false);

  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  assert.equal(await page.locator("#open-new-game-button").isDisabled(), true);
});

test("loans too small to cover the overdue repayments can't be picked", { timeout: 15000 }, async t => {
  const overdue = (principal, repayment) => ({ state: { balance: 0, waitingForLoan: true,
    loansTaken: { [principal]: true }, activeLoans: [{ principal, repayment, roundsLeft: 0 }] } });

  const { page } = await openGame(t, overdue(888, 1110));
  await page.locator("#bank-loan-button").click();
  assert.equal(await page.locator('[data-loan="444"]').isDisabled(), true);
  assert.equal(await page.locator('[data-loan="1500"]').isEnabled(), true);
  assert.match(await page.locator("#loan-warning").textContent(), /^1,110 gold is overdue/);

  const stuck = (await openGame(t, overdue(1500, 2025))).page;
  assert.equal(await stuck.locator("#bank-loan-button").isHidden(), true);
  assert.match(await stuck.locator("#bankrupt-copy").textContent(), /No remaining loan covers the 2,025 gold/);
});

test("a page that opens while the server is down connects once it answers", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t, { failFirstSession: true });
  assert.equal(server.sessionRequests, 2);
  assert.equal(await page.locator("#round-status").textContent(), "READY");
  assert.equal(await page.locator("#hold-button").isEnabled(), true);
});

test("the retry message gives the delay used while push events are down", { timeout: 15000 }, async t => {
  const { page } = await openGame(t, { dropEvents: true, failStatus: true });
  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-message").textContent.includes("Retrying status in about 0.5s."));
});

test("failed status checks in one round don't delay the next round's", { timeout: 15000 }, async t => {
  const { page } = await openGame(t, { dropEvents: true, failStatus: true });
  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-message").textContent.includes("Retrying status in about 2s."));
  await page.keyboard.up("Space");
  await expectSettled(page);

  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  await page.waitForRequest("**/api/round/status*", { timeout: 1000 });
});

test("a round played here but left out of the history fails verification", { timeout: 15000 }, async t => {
  const { page } = await openGame(t);
  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  await page.keyboard.up("Space");
  await expectSettled(page);
  await page.locator(".fairness-panel-summary").click();
  await page.locator("#verify-fairness-button").click();
  await page.waitForFunction(() => document.querySelector("#verify-fairness-status").textContent.includes("round 1 was played here but is missing"));
});

test("a cash-out recorded as a bust fails verification", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t);
  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  await page.keyboard.up("Space");
  await expectSettled(page);
  server.records = [{ id: "test-round-1", epoch: 1, nonce: 1, client_seed: server.state.clientSeed,
    status: "busted", crash_point: 1, stake: 88, payout: 0 }];
  await page.locator(".fairness-panel-summary").click();
  await page.locator("#verify-fairness-button").click();
  await page.waitForFunction(() => document.querySelector("#verify-fairness-status").textContent.includes("differs from the one shown"));
});

test("a client seed the server supplies for a new game is replaced", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t, { state: { clientSeed: "picked-by-the-server" } });
  assert.equal(server.clientSeeds.length, 1);
  assert.notEqual(server.clientSeeds[0], "picked-by-the-server");
  assert.equal(await page.locator("#fairness-client-seed").textContent(), server.clientSeeds[0]);
});

test("a client seed is sent again unchanged when the first reply is lost", { timeout: 15000 }, async t => {
  const { server } = await openGame(t, { state: { clientSeed: null }, failFirstClientSeed: true });
  assert.equal(server.clientSeeds.length, 2);
  assert.equal(server.clientSeeds[1], server.clientSeeds[0]);
});

const returnToTab = page => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

test("returning to the tab shows a balance another tab changed", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t);
  server.state.balance = 1087;
  await returnToTab(page);
  await page.waitForFunction(() => document.querySelector("#balance").textContent === "1,087");
});

test("focusing a window that stayed visible shows a balance another window changed", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t);
  server.state.balance = 1087;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector("#balance").textContent === "1,087");
});

test("a state reply that arrives after a round started here is ignored", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t);
  server.stateGate = Promise.withResolvers();
  const asked = page.waitForRequest("**/api/state");
  await returnToTab(page);
  await asked;
  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  const late = page.waitForResponse("**/api/state");
  server.stateGate.resolve();
  await (await late).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));

  assert.equal(await page.locator("#balance").textContent(), "800");
  await page.keyboard.up("Space");
  await expectSettled(page);
});

test("releasing while an uncertain start is being replayed still settles the round", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t, { failFirstStart: true, holdReplay: true });
  await pressHold(page);
  await server.replaying.promise;
  const released = page.waitForResponse("**/api/round/release-intent");
  await page.keyboard.up("Space");
  await released;
  server.replayGate.resolve();
  await expectSettled(page);
  assert.equal(new Set(server.startKeys).size, 1);
});

test("a second touch retries a failed cash-out with the same key", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t, { failFirstCashout: true });
  const touch = (type, pointerId) => page.locator("#hold-button").dispatchEvent(type, { pointerId, pointerType: "touch" });
  await touch("pointerdown", 1);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  await touch("pointerup", 1);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "CHECKING");
  await touch("pointerdown", 2);
  await touch("pointerup", 2);
  await expectSettled(page);
  assert.equal(server.startKeys.length, 1);
  assert.equal(server.cashoutKeys.length, 2);
  assert.equal(new Set(server.cashoutKeys).size, 1);
});

test("a crash during a hold shows the bust and the release sends no cash-out", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t);
  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  const { id, stake } = server.round;
  const item = { round: 1, roundId: id, stake, payout: 0, multiplier: 1.4, net: -stake, result: "BUSTED", repayments: [], at: Date.now() };
  (await server.events.promise).send(JSON.stringify({ type: "round-settled", result: "busted", roundId: id, crashPoint: 1.4,
    payout: 0, net: -stake, historyItem: item, state: { ...server.state, roundNumber: 1, history: [item] } }));
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "BUST");
  await page.keyboard.up("Space");

  assert.equal(await page.locator("#multiplier").textContent(), "x1.40");
  assert.equal(await page.locator("#balance").textContent(), "800");
  assert.equal(await page.locator("#round-message").textContent(), "Crashed at x1.40. You lost 88 gold.");
  assert.equal(server.cashoutKeys.length, 0);
});

test("a late cash-out response cannot replace a newer running round", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t, { holdCashout: true });
  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  await page.keyboard.up("Space");

  const result = await server.cashoutStarted.promise;
  (await server.events.promise).send(JSON.stringify({ type: "round-settled", ...result }));
  await expectSettled(page);

  await pressHold(page);
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "RUNNING");
  const lateResponse = page.waitForResponse("**/api/round/cashout");
  server.cashoutGate.resolve();
  await (await lateResponse).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));

  assert.equal(await page.locator("#round-status").textContent(), "RUNNING");
  assert.equal(await page.locator("#balance").textContent(), String(server.state.balance));
});

test("a confirmed x1.13 matches the board and history after cash-out and reload", { timeout: 15000 }, async t => {
  const { page } = await openGame(t, { cashoutMultiplier: 1.13 });
  await pressHold(page);
  await page.waitForFunction(() => Number(document.querySelector("#multiplier").textContent.slice(1)) >= 1.13);
  await page.keyboard.up("Space");
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "CASHED OUT");
  assert.equal(await page.locator("#multiplier").textContent(), "x1.13");
  assert.equal(await page.locator("#multiplier-caption").textContent(), "Cashed out at x1.13.");
  assert.equal(await page.locator(".history-multiplier").textContent(), "x1.13");

  await page.reload();
  await page.waitForFunction(() => document.querySelector("#round-status").textContent === "LAST ROUND SETTLED");
  assert.equal(await page.locator("#multiplier").textContent(), "x1.13");
  assert.equal(await page.locator("#multiplier-caption").textContent(), "Last cash-out at x1.13.");
  assert.equal(await page.locator(".history-multiplier").textContent(), "x1.13");
});

test("a commitment changed after play fails verification, even after a reload", { timeout: 15000 }, async t => {
  const { page, server } = await openGame(t);
  server.commitment = "b".repeat(64);
  await page.reload();
  await page.waitForFunction(() => !document.querySelector("#verify-fairness-button").disabled);
  await page.locator(".fairness-panel-summary").click();
  await page.locator("#verify-fairness-button").click();
  await page.waitForFunction(() => document.querySelector("#verify-fairness-status").textContent.includes("commitment differs"));
});
