import * as dialogs from "./dialogs.js";
import { ApiError } from "./api-client.js";
import { calculateVisibleMultiplierCents, estimateServerTime, nextServerTimeAnchor } from "./round-clock.js";

const GROWTH_CENTS_PER_SECOND = 80;
export const MAX_MULTIPLIER_CENTS = 1000;
// Lower request traffic; the server alarm settles rounds even when no browser is connected.
const STATUS_POLL_MS = 1000;
// If push events are not connected, poll more frequently so a short crash is not hidden
// for a full second. Keep the slower watchdog while the WebSocket is healthy.
const STATUS_FALLBACK_POLL_MS = 250;

// One round from press to settlement: start, hold, cash-out, status polling and recovery.
// It reads and writes the shared game state; session, loans and new games stay in game.js.
export function createRoundFlow({
  game,
  api,
  elements,
  renderer,
  formatGold,
  formatSignedGold,
  newIdempotencyKey,
  getBet,
  registerClientSeed,
  saveLastRound,
  saveShownResult,
  updateCommitment,
  applyState,
  refreshState,
  showBankruptcyPrompt,
  showGameOver
}) {
  const { setMessage, setRoundStatus, updateMultiplierDisplay, updateUI } = renderer;

  function estimatedServerTime() {
    return estimateServerTime(
      game.serverTimeAnchor,
      game.performanceTimeAnchor,
      performance.now(),
      Date.now()
    );
  }

  function syncServerClock(serverTime) {
    const receivedAt = performance.now();
    const anchor = nextServerTimeAnchor(
      game.serverTimeAnchor,
      game.performanceTimeAnchor,
      serverTime,
      receivedAt
    );
    if (!anchor) return;
    // Keep the visible clock from rewinding when a server response arrives late.
    game.serverTimeAnchor = anchor.serverTimeAnchor;
    game.performanceTimeAnchor = anchor.performanceTimeAnchor;
  }

  function settledMultiplierCents(multiplier) {
    return Math.max(100, Math.min(MAX_MULTIPLIER_CENTS, Math.round(Number(multiplier) * 100) || 100));
  }

  function setHoldPressed(pressed) {
    game.holdPressed = pressed;
    elements.holdButton.classList.toggle("is-holding", pressed);
    elements.holdButton.setAttribute("aria-pressed", String(pressed));
  }

  function takeHold(source, identifier) {
    game.holdSource = source;
    game.activePointerId = source === "pointer" ? identifier : null;
    game.keyboardCode = source === "keyboard" ? identifier : null;
  }

  function clearHoldState() {
    game.holdSource = null;
    game.activePointerId = null;
    game.keyboardCode = null;
    setHoldPressed(false);
  }

  function resetMultiplierBoard() {
    game.multiplierCents = 100;
    elements.multiplier.classList.remove("busted");
    updateMultiplierDisplay();
  }

  function stopAnimation() {
    if (game.animationFrameId !== null) cancelAnimationFrame(game.animationFrameId);
    game.animationFrameId = null;
  }

  function stopStatusPolling() {
    if (game.pollTimerId !== null) clearTimeout(game.pollTimerId);
    game.pollTimerId = null;
  }

  function cancelStatusPolling() {
    stopStatusPolling();
    game.pollAbortController?.abort();
  }

  function scheduleAnimation() {
    if (game.activeRound && !game.cashoutPending && game.animationFrameId === null) {
      game.animationFrameId = requestAnimationFrame(updateRoundFrame);
    }
  }

  function updateRoundFrame() {
    game.animationFrameId = null;
    if (!game.activeRound || game.cashoutPending) return;
    game.multiplierCents = calculateVisibleMultiplierCents(
      estimatedServerTime(),
      game.activeRound.startedAt,
      GROWTH_CENTS_PER_SECOND,
      MAX_MULTIPLIER_CENTS
    );
    // This animation is cosmetic. Only the server decides if a cash-out beats the crash.
    updateMultiplierDisplay();
    scheduleAnimation();
  }

  // statusFailureCount is capped where it is raised.
  function statusPollDelay() {
    const pushConnected = game.eventSocket?.readyState === WebSocket.OPEN;
    const baseDelay = pushConnected ? STATUS_POLL_MS : STATUS_FALLBACK_POLL_MS;
    return Math.min(30_000, baseDelay * (2 ** game.statusFailureCount));
  }

  function scheduleStatusPoll() {
    stopStatusPolling();
    if (!game.activeRound || document.hidden || game.cashoutPending) return;
    game.pollTimerId = setTimeout(async () => {
      game.pollTimerId = null;
      await pollRoundStatus();
      if (game.activeRound) scheduleStatusPoll();
    }, statusPollDelay());
  }

  async function pollRoundStatus() {
    if (!game.activeRound || game.pollAbortController || game.cashoutPending) return;
    const roundId = game.activeRound.id;
    const pollController = new AbortController();
    game.pollAbortController = pollController;
    try {
      const result = await api(`/api/round/status?id=${encodeURIComponent(roundId)}`, { signal: pollController.signal });
      if (game.activeRound?.id !== roundId) return;
      game.statusFailureCount = 0;
      if (result.status === "running") {
        // Estimate server clock offset for a smoother display; only server responses settle a round.
        syncServerClock(result.serverTime);
        if (!game.cashoutPending) scheduleAnimation();
        return;
      }
      await finishFromServerResult(result, roundId);
    } catch (error) {
      // Cash-out deliberately aborts a redundant status request. Don't surface that as a network failure.
      if (game.activeRound?.id !== roundId || game.cashoutPending || pollController.signal.aborted) return;
      game.statusFailureCount = Math.min(game.statusFailureCount + 1, 5);
      setMessage(`Connection interrupted. Your round remains server-controlled. Retrying status in about ${statusPollDelay() / 1000}s. ${error.message}`, "danger");
    } finally {
      if (game.pollAbortController === pollController) game.pollAbortController = null;
    }
  }

  function recoverRound(activeRound) {
    game.activeRound = {
      id: activeRound.id,
      stake: Number(activeRound.stake),
      startedAt: Number(activeRound.startedAt),
      commitment: activeRound.commitment || game.commitment,
      cashoutKey: null
    };
    game.recoveredRound = true;
    game.multiplierCents = calculateVisibleMultiplierCents(
      estimatedServerTime(), game.activeRound.startedAt, GROWTH_CENTS_PER_SECOND, MAX_MULTIPLIER_CENTS
    );
    elements.multiplier.classList.add("live");
    elements.multiplier.classList.remove("busted");
    elements.meterTrack.classList.remove("busted");
    elements.holdButtonTitle.textContent = "ROUND RECOVERED";
    elements.multiplierCaption.textContent = "This round was interrupted. Its committed result will settle automatically; cash-out is disabled after recovery.";
    setRoundStatus("RUNNING", "live");
    setMessage("Recovered an interrupted round. The server will settle it at its committed crash or x10 cap.", "danger");
    setHoldPressed(false);
    scheduleAnimation();
    scheduleStatusPoll();
    updateUI();
    // A recovered round had no continuous client-side hold. Do not allow a retrospective cash-out;
    // the Durable Object alarm settles it at the committed crash or x10 cap. The status poll only
    // refreshes the displayed result and does not change the outcome.
  }

  function showRecoveredLastResult(state) {
    const item = Array.isArray(state?.history) ? state.history.at(-1) : null;
    if (!item) {
      setMessage("Connected to the game server. Ready to play.");
      return;
    }
    game.multiplierCents = settledMultiplierCents(item.multiplier);
    const displayedMultiplier = (game.multiplierCents / 100).toFixed(2);
    elements.multiplier.classList.remove("live");
    updateMultiplierDisplay();
    if (item.result === "BUSTED") {
      elements.multiplier.classList.add("busted");
      elements.meterTrack.classList.add("busted");
      elements.multiplierCaption.textContent = `Last round crashed at x${displayedMultiplier}.`;
      elements.holdButtonTitle.textContent = "BUST";
      setRoundStatus("BUST", "busted");
      setMessage(`Recovered session: round ${item.round} crashed at x${displayedMultiplier}. Lost ${formatGold(item.stake)} gold.`, "danger");
    } else {
      elements.multiplier.classList.remove("busted");
      elements.meterTrack.classList.remove("busted");
      elements.multiplierCaption.textContent = `Last cash-out at x${displayedMultiplier}.`;
      elements.holdButtonTitle.textContent = "HOLD TO START";
      setRoundStatus("LAST ROUND SETTLED");
      setMessage(`Recovered session: last round paid ${formatGold(item.payout)} gold · net ${formatSignedGold(item.net)}.`, "success");
    }
  }

  function sendEarlyReleaseIntent() {
    const pending = game.pendingStart;
    if (!pending?.releaseRequested || !game.clientSeed || pending.releasePromise) return;
    const releaseKey = newIdempotencyKey();
    // Reuse the server's cash-out key if a fallback request needs to confirm the result.
    pending.cashoutKey = `early_${releaseKey}`;
    pending.releasePromise = api("/api/round/release-intent", {
      method: "POST",
      // The board stays at x1.00 while startup is pending.
      body: { startKey: pending.key, requestedMultiplierCents: 100 },
      idempotencyKey: releaseKey,
      keepalive: true
    }).then((result) => {
      pending.releaseResult = result;
      return result;
    }).catch((error) => {
      pending.releaseResult = { releaseMode: "failed", error };
      return pending.releaseResult;
    });
  }

  async function startRound(source, identifier = null) {
    if (!game.ready || game.activeRound || game.pendingStart || game.resetPending || game.gameOver || game.waitingForLoan || game.balance <= 0) return;
    const stake = getBet();
    if (stake === null) {
      elements.betNote.textContent = `Enter a whole number between 1 and ${formatGold(game.balance)}.`;
      elements.betNote.classList.add("error");
      return;
    }

    const pending = {
      key: newIdempotencyKey(), stake,
      roundNumberBeforeStart: game.roundNumber,
      requestSent: false, releaseRequested: false, releasePromise: null,
      releaseResult: null, cashoutKey: null, settlementEvent: null
    };
    game.pendingStart = pending;
    elements.betNote.textContent = "The server validates and deducts your stake.";
    elements.betNote.classList.remove("error");
    resetMultiplierBoard();
    takeHold(source, identifier);
    elements.holdButtonTitle.textContent = "STARTING ROUND…";
    setHoldPressed(true);
    setMessage("Starting your round…");
    updateUI();

    try {
      // Repair seed registration if a previous reset succeeded but its follow-up failed.
      await registerClientSeed();
      sendEarlyReleaseIntent();
      pending.requestSent = true;
      const response = await api("/api/round/start", {
        method: "POST", body: { stake }, idempotencyKey: pending.key
      });
      await handleStartResponse(response, pending);
    } catch (error) {
      await recoverFailedStart(error, pending);
    } finally {
      if (game.pendingStart === pending) game.pendingStart = null;
      updateUI();
    }
  }

  async function handleStartResponse(response, pending) {
    saveLastRound(response.round);
    pending.round = response.round;
    if (game.pendingStart !== pending) return;
    syncServerClock(response.serverTime);
    const event = pending.settlementEvent;
    const release = pending.releaseResult;
    // Waiting for the parallel release would delay handling the start response.
    // Use an arrived result; otherwise the cash-out below confirms it.
    let settlement = null;
    if (response.result && response.roundId && response.state) settlement = response;
    else if (event?.roundId === response.round?.id) settlement = event;
    else if (pending.releaseRequested && release?.releaseMode === "settled" && release.roundId && release.state) settlement = release;

    if (settlement) {
      await finishFromServerResult(settlement, settlement.roundId, pending);
      return;
    }
    game.pendingStart = null;
    activateStartedRound(response, pending);
    if (pending.releaseRequested) await cashOut();
  }

  function activateStartedRound(response, pending) {
    game.balance = response.state.balance;
    game.activeRound = { ...response.round, cashoutKey: pending.releaseRequested ? pending.cashoutKey : null };
    game.recoveredRound = false;
    elements.multiplier.classList.add("live");
    setHoldPressed(true);
    elements.holdButtonTitle.textContent = "RELEASE TO CASH OUT";
    elements.multiplierCaption.textContent = "Release to cash out at the current multiplier.";
    setRoundStatus("RUNNING", "live");
    setMessage(`Bet placed: ${formatGold(pending.stake)} gold.`, "success");
    updateUI();
    scheduleAnimation();
    scheduleStatusPoll();
  }

  async function recoverFailedStart(error, pending) {
    const release = pending.releaseResult;
    if (pending.releaseRequested && release?.releaseMode === "settled" && release.roundId && release.state) {
      await finishFromServerResult(release, release.roundId, pending);
      return;
    }

    // A lost response does not mean the start failed. Replay the same key, not a new bet.
    if (pending.requestSent && (!(error instanceof ApiError) || error.status >= 500)) {
      let replay = null;
      try {
        replay = await api("/api/round/start", {
          method: "POST", body: { stake: pending.stake }, idempotencyKey: pending.key
        });
      } catch { /* Reconcile against current state below. */ }
      if (replay?.round?.id || (replay?.result && replay.roundId && replay.state)) {
        await handleStartResponse(replay, pending);
        return;
      }
    }

    try {
      const restored = await refreshState();
      game.pendingStart = null;
      clearHoldState();
      if (restored.activeRound) {
        // Without a matching start-key replay, this could be another tab's round.
        // refreshState marks it recovered so this tab cannot cash it out.
        setMessage("An active round exists for this session, but this tab could not verify that it started the round. The server will settle it automatically.", "danger");
        return;
      }
      if (pending.releaseRequested && Number(restored.roundNumber) > Number(pending.roundNumberBeforeStart)) {
        showRecoveredLastResult(restored);
        return;
      }
    } catch { /* Preserve the original request error. */ }
    game.pendingStart = null;
    clearHoldState();
    elements.holdButtonTitle.textContent = "HOLD TO START";
    setRoundStatus("READY");
    setMessage(error.message || "The server could not start the round.", "danger");
  }

  async function finishFromServerResult(response, roundId, pending = null) {
    const isCurrent = () => pending ? game.pendingStart === pending : game.activeRound?.id === roundId;
    if (!roundId || !isCurrent() || game.settlingRoundId === roundId) return;
    const result = response.result || response.status;
    if (result === "running") return;
    game.settlingRoundId = roundId;
    try {
      if (!response.state) {
        const snapshot = await api("/api/state");
        if (!isCurrent()) return;
        response.state = snapshot.state;
        updateCommitment(snapshot);
      }
    } catch (error) {
      if (isCurrent()) {
        setMessage(`Round settled, but refreshing the wallet failed. Reconnecting… ${error.message}`, "danger");
        void refreshState().catch(() => {});
      }
      return;
    } finally {
      if (game.settlingRoundId === roundId) game.settlingRoundId = null;
    }
    const historyItem = response.historyItem || (response.state.history || []).find((item) => item.roundId === roundId) || null;
    // Settling endpoints include a bust crash point. Avoid a second API request for presentation.
    const crashPoint = response.crashPoint;
    const round = pending ? pending.round : game.activeRound;

    game.recoveredRound = false;
    game.cashoutPending = false;
    game.pendingStart = null;
    game.statusFailureCount = 0;
    stopAnimation();
    cancelStatusPolling();
    clearHoldState();
    game.activeRound = null;
    elements.multiplier.classList.remove("live");

    applyState(response.state, response.profile, { updateModals: false });
    const isBust = result === "busted";
    const multiplier = isBust
      ? (Number.isFinite(Number(crashPoint)) ? Number(crashPoint) : Math.max(1, Number(historyItem?.multiplier) || 1))
      : response.multiplier ?? historyItem?.multiplier ?? MAX_MULTIPLIER_CENTS / 100;
    game.multiplierCents = settledMultiplierCents(multiplier);
    const displayedMultiplier = (game.multiplierCents / 100).toFixed(2);
    updateMultiplierDisplay();
    const payout = Number(response.payout ?? historyItem?.payout ?? 0);
    // A round recovered after a reload has no round number to save it under.
    if (round?.nonce) saveShownResult(round, isBust ? { crashPoint: game.multiplierCents / 100 } : { payout });

    if (isBust) {
      elements.multiplier.classList.add("busted");
      elements.meterTrack.classList.add("busted");
      elements.multiplierCaption.textContent = `Crashed at x${displayedMultiplier}.`;
      elements.holdButtonTitle.textContent = "BUST";
      setRoundStatus("BUST", "busted");
      setMessage(`Crashed at x${displayedMultiplier}. You lost ${formatGold(historyItem?.stake ?? response.state?.history?.at(-1)?.stake ?? 0)} gold.`, "danger");
    } else {
      elements.multiplier.classList.remove("busted");
      elements.meterTrack.classList.remove("busted");
      elements.multiplierCaption.textContent = `Cashed out at x${displayedMultiplier}.`;
      elements.holdButtonTitle.textContent = "HOLD TO START";
      setRoundStatus("CASHED OUT");
      const net = response.net ?? historyItem?.net ?? 0;
      setMessage(`Payout ${formatGold(payout)} gold · net ${formatSignedGold(net)}.`, "success");
    }

    if (response.state.gameOver) {
      showGameOver("LOAN DEFAULT", "An overdue loan could not be repaid. This game has ended.", "Loan not repaid");
    } else if (response.state.waitingForLoan && response.state.balance <= 0) {
      showBankruptcyPrompt();
    } else {
      dialogs.closeAll();
    }
    updateUI();
  }

  function showCashoutPending() {
    // Give immediate feedback on release, while keeping the payout itself server-confirmed.
    stopAnimation();
    cancelStatusPolling();
    elements.holdButtonTitle.textContent = "CASHING OUT…";
    setHoldPressed(false);
    setRoundStatus("CASHING OUT");
    setMessage("Release received. Confirming your payout…");
  }

  function requestEarlyRelease() {
    game.pendingStart.releaseRequested = true;
    showCashoutPending();
    sendEarlyReleaseIntent();
  }

  async function cashOut() {
    if (game.pendingStart) {
      requestEarlyRelease();
      return;
    }
    if (!game.activeRound || game.cashoutPending || game.recoveredRound) return;
    const requestedMultiplierCents = game.multiplierCents;
    game.cashoutPending = true;
    showCashoutPending();
    if (!game.activeRound.cashoutKey) game.activeRound.cashoutKey = newIdempotencyKey();
    const roundId = game.activeRound.id;
    try {
      const response = await api("/api/round/cashout", {
        method: "POST",
        body: { roundId, requestedMultiplierCents },
        idempotencyKey: game.activeRound.cashoutKey,
        // The release may come from pagehide, so let the request outlive the page.
        keepalive: true
      });
      await finishFromServerResult(response, roundId);
    } catch (error) {
      // The WebSocket can confirm settlement before a slower HTTP cash-out times out.
      // Do not overwrite that result or reopen recovery UI after the round is already done.
      if (game.activeRound?.id !== roundId) return;
      game.cashoutPending = false;
      if (error.status === 409) {
        try {
          const status = await api(`/api/round/status?id=${encodeURIComponent(roundId)}`);
          if (status.status !== "running") {
            await finishFromServerResult(status, roundId);
            return;
          }
        } catch { /* show the original message below */ }
      }
      if (game.activeRound?.id !== roundId) return;
      elements.holdButtonTitle.textContent = "CHECKING RESULT";
      setRoundStatus("CHECKING");
      setMessage(`Cash-out wasn't confirmed yet. Checking the round state. ${error.message}`, "danger");
      await pollRoundStatus();
      if (game.activeRound && !game.cashoutPending) scheduleStatusPoll();
    }
  }

  // A failed cash-out leaves the round running with the hold released. A new press takes
  // the hold over so its release can retry. Touch gives every press a new pointerId.
  function retakeReleasedHold(source, identifier) {
    if (game.holdPressed) return;
    takeHold(source, identifier);
  }

  function releaseHold(source, identifier = null) {
    if (game.pendingStart && game.holdSource === source) {
      if (source === "pointer" && game.activePointerId !== identifier) return;
      if (source === "keyboard" && game.keyboardCode !== identifier) return;
      requestEarlyRelease();
      return;
    }
    if (!game.activeRound || game.holdSource !== source) return;
    if (source === "pointer" && game.activePointerId !== identifier) return;
    if (source === "keyboard" && game.keyboardCode !== identifier) return;
    void cashOut();
  }

  function releaseAnyHold() {
    if (game.pendingStart && game.holdSource) {
      requestEarlyRelease();
      return;
    }
    if (game.activeRound && game.holdSource) {
      void cashOut();
    }
  }

  return {
    finishFromServerResult, pollRoundStatus, recoverRound, releaseAnyHold, releaseHold, resetMultiplierBoard,
    retakeReleasedHold, scheduleStatusPoll, showRecoveredLastResult, startRound, stopStatusPolling, syncServerClock
  };
}
