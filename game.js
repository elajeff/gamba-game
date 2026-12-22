import * as dialogs from "./dialogs.js";
import { createApiClient } from "./api-client.js";
import { createGameRenderer, createLoanElements } from "./game-renderer.js";
import { LOANS } from "./loans.js";
import { initGalaxyCanvas } from "./galaxy-background.js";
import { verifyFairnessHistory } from "./fairness-client.js";
import { MAX_MULTIPLIER_CENTS, createRoundFlow } from "./round-flow.js";
import { readLastReveal, readSeenSeeds, readStoredSession, rememberLastRound, rememberSeenSeed, rememberShownResult, storeJson } from "./browser-storage.js";

/*
 * gamba — backend-connected browser client
 * The browser renders the game. The Cloudflare Worker owns balance, loans,
 * round settlement, crash point and fairness seeds.
 */
const API_BASE = String(window.GAMBA_API_BASE || "").replace(/\/+$/, "");
const SESSION_STORAGE_KEY = "gamba.backend-session.v1";
const LAST_REVEAL_KEY = "gamba.last-reveal.v1";
const SEEN_SEEDS_KEY = "gamba.seen-seeds.v1";
const STARTING_GOLD = 888;
const API_REQUEST_TIMEOUT_MS = 12_000;

const elements = {
  balance: document.getElementById("balance"),
  betInput: document.getElementById("bet-input"),
  betNote: document.getElementById("bet-note"),
  maxButton: document.getElementById("max-button"),
  multiplier: document.getElementById("multiplier"),
  multiplierCaption: document.getElementById("multiplier-caption"),
  meterTrack: document.getElementById("meter-track"),
  meterFill: document.getElementById("meter-fill"),
  roundStatus: document.getElementById("round-status"),
  roundMessage: document.getElementById("round-message"),
  holdButton: document.getElementById("hold-button"),
  holdButtonTitle: document.getElementById("hold-button-title"),
  loanStatus: document.getElementById("loan-status"),
  loanDescription: document.getElementById("loan-description"),
  loanRounds: document.getElementById("loan-rounds"),
  historyList: document.getElementById("history-list"),
  statRounds: document.getElementById("stat-rounds"),
  statWinRate: document.getElementById("stat-win-rate"),
  statNet: document.getElementById("stat-net-result"),
  statBestMultiplier: document.getElementById("stat-best-multiplier"),
  statStaked: document.getElementById("stat-total-staked"),
  statPayout: document.getElementById("stat-total-payout"),
  leaderboardList: document.getElementById("leaderboard-list"),
  acceptDefeatButton: dialogs.elements.acceptDefeatButton,
  bankLoanButton: dialogs.elements.bankLoanButton,
  loanCloseButton: document.getElementById("loan-close-button"),
  loanWarning: document.getElementById("loan-warning"),
  newGameButton: dialogs.elements.newGameButton,
  openNewGameButton: document.getElementById("open-new-game-button"),
  fairnessCommitment: document.getElementById("fairness-commitment"),
  fairnessClientSeed: document.getElementById("fairness-client-seed"),
  fairnessMessage: document.getElementById("fairness-message"),
  copyCommitmentButton: document.getElementById("copy-commitment-button"),
  lastRevealPanel: document.getElementById("last-reveal-panel"),
  lastRevealEpoch: document.getElementById("last-reveal-epoch"),
  lastRevealSeed: document.getElementById("last-reveal-seed"),
  lastRevealCommitment: document.getElementById("last-reveal-commitment"),
  verifyFairnessButton: document.getElementById("verify-fairness-button"),
  verifyFairnessStatus: document.getElementById("verify-fairness-status")
};
const { loanOptionButtons, loanStatusElements } = createLoanElements(LOANS, formatGold);
const quickBetButtons = [...document.querySelectorAll(".quick-bets button")];

const game = {
  ready: false,
  initializing: true,
  sessionId: null,
  token: null,
  balance: STARTING_GOLD,
  multiplierCents: 100,
  serverTimeAnchor: null,
  performanceTimeAnchor: null,
  activeRound: null,
  recoveredRound: false,
  pendingStart: null,
  cashoutPending: false,
  loanPending: false,
  resetPending: false,
  endPending: false,
  holdPressed: false,
  holdSource: null,
  activePointerId: null,
  keyboardCode: null,
  animationFrameId: null,
  pollTimerId: null,
  pollAbortController: null,
  statusFailureCount: 0,
  eventSocket: null,
  eventReconnectTimer: null,
  eventReconnectAttempts: 0,
  settlingRoundId: null,
  gameOver: false,
  waitingForLoan: false,
  activeLoans: [],
  loansTaken: {},
  loansRepaid: {},
  profile: { stats: null, leaderboard: [] },
  roundNumber: 0,
  epoch: null,
  commitment: null,
  clientSeed: null,
  lastReveal: null
};

const api = createApiClient({
  baseUrl: API_BASE,
  getToken: () => game.token,
  timeoutMs: API_REQUEST_TIMEOUT_MS
});

const renderer = createGameRenderer({
  elements,
  loanOptionButtons,
  quickBetButtons,
  loanStatusElements,
  loans: LOANS,
  maxMultiplierCents: MAX_MULTIPLIER_CENTS,
  getGame: () => game,
  formatGold,
  formatSignedGold,
  hasUsedAllLoans,
  isUsableLoan,
  overdueTotal
});
const { setMessage, setRoundStatus, renderHistory, renderProfile, updateLoanOptions, updateUI } = renderer;

const {
  finishFromServerResult, pollRoundStatus, recoverRound, releaseAnyHold, releaseHold, resetMultiplierBoard,
  retakeReleasedHold, scheduleStatusPoll, showRecoveredLastResult, startRound, stopStatusPolling, syncServerClock
} = createRoundFlow({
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
});

function loadStoredSession() {
  try {
    return readStoredSession(localStorage, SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function loadSavedLastReveal() {
  try {
    return readLastReveal(localStorage, LAST_REVEAL_KEY);
  } catch {
    return null;
  }
}

function formatGold(amount) {
  return Math.floor(Number(amount) || 0).toLocaleString("en-US");
}

function formatSignedGold(amount) {
  const value = Number(amount) || 0;
  return `${value >= 0 ? "+" : "−"}${formatGold(Math.abs(value))}`;
}

function newIdempotencyKey() {
  return window.crypto.randomUUID().replace(/-/g, "");
}

function newClientSeed() {
  const bytes = new Uint8Array(16);
  window.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function getBet() {
  const value = Number(elements.betInput.value);
  if (!Number.isSafeInteger(value) || value < 1 || value > game.balance) return null;
  return value;
}


function applyProfile(profile) {
  if (!profile || typeof profile !== "object") return;
  game.profile = {
    stats: profile.stats || game.profile?.stats || null,
    leaderboard: Array.isArray(profile.leaderboard) ? profile.leaderboard : (game.profile?.leaderboard || [])
  };
  renderProfile();
}

function hasUsedAllLoans(flags = game.loansTaken) {
  return Object.keys(LOANS).every((principal) => Boolean(flags?.[principal]));
}

function overdueTotal() {
  return game.activeLoans.filter((loan) => loan.roundsLeft <= 0).reduce((sum, loan) => sum + loan.repayment, 0);
}

// The server collects overdue repayments out of a new loan and ends the game if it falls short.
function isUsableLoan(principal) {
  return !game.loansTaken[principal] && Number(principal) >= overdueTotal();
}

function hasUsableLoan() {
  return Object.keys(LOANS).some(isUsableLoan);
}

function renderFairness() {
  elements.fairnessCommitment.textContent = game.commitment || "Waiting for server commitment…";
  elements.fairnessClientSeed.textContent = game.clientSeed || "Client seed not set";
  elements.copyCommitmentButton.disabled = !game.commitment;
  elements.verifyFairnessButton.disabled = !game.ready;
  elements.fairnessMessage.textContent = game.commitment && game.clientSeed
    ? "No action needed to play. Verify previous rounds after a new game reveals their seed."
    : "Connecting to server…";

  const savedReveal = game.lastReveal;
  if (savedReveal) {
    elements.lastRevealPanel.hidden = false;
    elements.lastRevealEpoch.textContent = `Seed batch ${savedReveal.epoch} · revealed`;
    elements.lastRevealSeed.textContent = savedReveal.serverSeed;
    elements.lastRevealCommitment.textContent = savedReveal.commitment;
  } else {
    elements.lastRevealPanel.hidden = true;
    elements.lastRevealSeed.textContent = "";
    elements.lastRevealCommitment.textContent = "";
  }
}

function saveLastReveal(revealed) {
  game.lastReveal = {
    epoch: revealed.epoch,
    serverSeed: revealed.serverSeed,
    commitment: revealed.commitment
  };
  try {
    storeJson(localStorage, LAST_REVEAL_KEY, game.lastReveal);
  } catch { /* The server's fairness endpoint remains authoritative if browser storage is unavailable. */ }
  renderFairness();
}

function applyState(state, profile = null, { updateModals = true } = {}) {
  if (!state) throw new Error("Backend returned no game state.");
  game.balance = Number(state.balance);
  game.roundNumber = Number(state.roundNumber) || 0;
  game.gameOver = Boolean(state.gameOver);
  game.waitingForLoan = Boolean(state.waitingForLoan);
  game.activeLoans = Array.isArray(state.activeLoans) ? state.activeLoans : [];
  game.loansTaken = state.loansTaken;
  game.loansRepaid = state.loansRepaid;
  game.clientSeed = state.clientSeed || null;
  if (profile) applyProfile(profile);
  renderHistory(Array.isArray(state.history) ? state.history : []);
  updateUI();

  if (!updateModals) return;
  if (game.gameOver && !game.activeRound) {
    showGameOver("GAME OVER", "This game has ended. Start a new game to begin another seed batch.", "Game over");
  } else if (game.waitingForLoan && game.balance <= 0 && !game.activeRound) {
    showBankruptcyPrompt();
  } else if (!game.waitingForLoan) {
    dialogs.closeAll();
  }
}

async function registerClientSeed() {
  const saved = loadSeenSeeds()[game.epoch];
  // Before the first round, replace a seed this browser didn't make: the server could have picked it.
  // Later than that a new seed wouldn't match the earlier rounds, so the batch is left as not compared.
  if (game.clientSeed && (saved || game.roundNumber)) return;
  const seed = saved?.clientSeed || newClientSeed();
  // Saved before sending, so a retry or another tab sends the same seed.
  // The commitment has already been received from /api/session or /api/state.
  try {
    rememberSeenSeed(localStorage, SEEN_SEEDS_KEY, game.sessionId, game.epoch,
      { commitment: game.commitment, clientSeed: seed });
  } catch { /* Without storage the batch is reported as not compared. */ }
  await api("/api/client-seed", { method: "POST", body: { clientSeed: seed }, idempotencyKey: newIdempotencyKey() });
  game.clientSeed = seed;
  renderFairness();
}

function saveLastRound(round) {
  try {
    rememberLastRound(localStorage, SEEN_SEEDS_KEY, game.sessionId, round);
  } catch { /* Without storage only gaps between rounds can be found. */ }
}

function saveShownResult(round, result) {
  try {
    rememberShownResult(localStorage, SEEN_SEEDS_KEY, game.sessionId, round, result);
  } catch { /* Without storage the result can't be compared later. */ }
}

function loadSeenSeeds() {
  try {
    return readSeenSeeds(localStorage, SEEN_SEEDS_KEY, game.sessionId);
  } catch {
    return {};
  }
}

function updateCommitment(snapshot) {
  if (snapshot?.commitment) {
    game.commitment = snapshot.commitment;
    game.epoch = snapshot.epoch;
  }
  renderFairness();
}

function scheduleEventReconnect() {
  if (game.eventReconnectTimer !== null || !game.token || document.hidden) return;
  const delay = Math.min(15_000, 500 * (2 ** Math.min(game.eventReconnectAttempts, 5)));
  game.eventReconnectAttempts = Math.min(game.eventReconnectAttempts + 1, 5);
  game.eventReconnectTimer = setTimeout(() => {
    game.eventReconnectTimer = null;
    connectRoundEvents();
  }, delay);
}

function connectRoundEvents() {
  if (!API_BASE || !game.token || document.hidden) return;
  if (game.eventSocket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(game.eventSocket.readyState)) return;
  const wsBase = API_BASE.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  let socket;
  try {
    // WebSocket cannot set Authorization headers; the Worker verifies this signed token
    // from a subprotocol, never from a query string, then selects only gamba-events-v1.
    socket = new WebSocket(`${wsBase}/api/round/events`, ["gamba-events-v1", `gamba-auth.${game.token}`]);
  } catch {
    scheduleEventReconnect();
    return;
  }
  game.eventSocket = socket;
  socket.addEventListener("open", () => {
    if (game.eventSocket !== socket) return;
    game.eventReconnectAttempts = 0;
    // Switch back to the low-traffic watchdog as soon as push delivery is healthy.
    if (game.activeRound) scheduleStatusPoll();
  });
  socket.addEventListener("message", (event) => {
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    syncServerClock(payload.serverTime);
    if (payload.type !== "round-settled" || !payload.roundId) return;
    if (game.activeRound?.id === payload.roundId) {
      void finishFromServerResult(payload, payload.roundId);
    } else if (game.pendingStart && payload.startKey === game.pendingStart.key) {
      // A very fast crash may settle before the start HTTP response reaches this browser.
      game.pendingStart.settlementEvent = payload;
    }
  });
  socket.addEventListener("close", () => {
    if (game.eventSocket !== socket) return;
    game.eventSocket = null;
    if (game.activeRound) scheduleStatusPoll();
    scheduleEventReconnect();
  });
  socket.addEventListener("error", () => {
    try { socket.close(); } catch { /* close event performs reconnect */ }
  });
}

async function openSession(snapshot, resumed) {
  syncServerClock(snapshot.serverTime);
  updateCommitment(snapshot);
  applyState(snapshot.state, snapshot.profile);
  await registerClientSeed();
  game.ready = true;
  if (!resumed) setMessage("Connected securely. Ready to play.", "success");
  else if (snapshot.state.activeRound) recoverRound(snapshot.state.activeRound);
  else showRecoveredLastResult(snapshot.state);
  updateUI();
  renderFairness();
  connectRoundEvents();
}

async function initializeBackend() {
  if (!API_BASE) throw new Error("Backend URL is not configured. Open backend-config.js and set GAMBA_API_BASE.");
  const stored = loadStoredSession();
  if (stored) {
    game.sessionId = stored.sessionId;
    game.token = stored.token;
    try {
      await openSession(await api("/api/state"), true);
      return;
    } catch (error) {
      if (error.status !== 401) throw error;
      try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch { /* ignore */ }
      game.sessionId = null;
      game.token = null;
    }
  }

  const created = await api("/api/session", { method: "POST", body: {}, auth: false });
  if (!created.token || !created.sessionId || !created.state) throw new Error("The backend returned an incomplete session response.");
  game.sessionId = created.sessionId;
  game.token = created.token;
  try {
    storeJson(localStorage, SESSION_STORAGE_KEY, {
      sessionId: game.sessionId,
      token: game.token
    });
  } catch {
    setMessage("Persistent storage is unavailable. This game can still run, but reopening the browser may create a new session.", "danger");
  }
  await openSession(created, false);
}

function applySnapshot(snapshot) {
  syncServerClock(snapshot.serverTime);
  updateCommitment(snapshot);
  applyState(snapshot.state, snapshot.profile);
  if (snapshot.state.activeRound && (!game.activeRound || game.activeRound.id !== snapshot.state.activeRound.id)) {
    recoverRound(snapshot.state.activeRound);
  }
  return snapshot.state;
}

async function refreshState() {
  return applySnapshot(await api("/api/state"));
}

// Another tab may have played since this one was last shown.
async function refreshOnReturn() {
  const busy = () => game.activeRound || game.pendingStart || game.resetPending || game.loanPending;
  if (!game.ready || busy() || dialogs.elements.loanModal.open || dialogs.elements.newGameModal.open) return;
  const { balance, roundNumber } = game;
  try {
    const snapshot = await api("/api/state");
    // A round, loan or reset started here meanwhile makes this reply old.
    if (busy() || game.balance !== balance || game.roundNumber !== roundNumber) return;
    applySnapshot(snapshot);
  } catch { /* The next action reports a connection problem. */ }
}

// The dialog backdrop covers the page message, so failures from dialog buttons are repeated
// inside the dialogs. Only the open dialog's line is visible.
function setDialogError(message) {
  setMessage(message, "danger");
  dialogs.showError(message);
}

function showBankruptcyPrompt() {
  if (game.balance > 0 || !game.waitingForLoan || game.gameOver) return;
  const due = overdueTotal();
  updateUI();
  dialogs.showBankruptcy({
    allLoansUsed: hasUsedAllLoans(),
    canBorrow: hasUsableLoan(),
    overdueText: due ? formatGold(due) : null,
    hasActiveLoans: game.activeLoans.length > 0
  });
}

function showExhaustedLoansEndState() {
  updateUI();
  dialogs.showExhaustedLoans();
}

function showGameOver(eyebrow, copy, title = "Game over") {
  updateUI();
  dialogs.showGameOver(eyebrow, copy, title, formatGold(game.balance));
}

async function acceptDefeat() {
  if (!game.ready || game.endPending || game.activeRound) return;
  game.endPending = true;
  elements.acceptDefeatButton.disabled = true;
  const couldBorrow = hasUsableLoan();
  try {
    const response = await api("/api/game/end", { method: "POST", body: {}, idempotencyKey: newIdempotencyKey() });
    const allLoansUsed = hasUsedAllLoans(response.state.loansTaken);
    if (allLoansUsed) {
      applyState(response.state, response.profile, { updateModals: false });
      dialogs.closeAll();
      setMessage("All three loans were used. Starting a new game…", "success");
      await startNewGame();
      // If the reset request fails, reuse the same dialog as a retry path instead of opening a second one.
      if (game.gameOver) showExhaustedLoansEndState();
    } else {
      dialogs.closeAll();
      applyState(response.state, response.profile);
      if (couldBorrow) showGameOver("BALANCE DEPLETED", "Your balance reached 0 gold and you chose not to borrow again.", "No gold left");
      else showGameOver("LOAN DEFAULT", "No remaining loan could cover the overdue repayments.", "Loan not repaid");
    }
  } catch (error) {
    setDialogError(error.message || "Couldn't end this game on the server.");
  } finally {
    game.endPending = false;
    elements.acceptDefeatButton.disabled = false;
  }
}

function openLoanModal() {
  if (game.balance > 0 || !game.waitingForLoan || game.gameOver || game.activeRound) return;
  if (!hasUsableLoan()) return;
  updateLoanOptions();
  dialogs.showLoan();
}

function closeLoanModal() {
  dialogs.closeLoan(game.waitingForLoan);
  if (!game.waitingForLoan) elements.holdButton.focus();
}

async function takeLoan(principal) {
  if (!LOANS[principal] || game.loanPending || game.activeRound) return;
  game.loanPending = true;
  updateUI();
  try {
    const response = await api("/api/loan", { method: "POST", body: { principal }, idempotencyKey: newIdempotencyKey() });
    dialogs.closeAll();
    applyState(response.state, response.profile);
    if (response.defaulted || response.state.gameOver) {
      showGameOver("LOAN DEFAULT", "The overdue repayments could not be settled. This game has ended.", "Loan not repaid");
      return;
    }
    const extension = Number(response.extension) || 0;
    const extText = extension ? ` Existing deadlines and this loan's deadline were extended by ${extension} ${extension === 1 ? "round" : "rounds"}.` : "";
    const immediate = (response.immediateRepayments || []).map((item) => `${formatGold(item.repayment)} gold`).join(" and ");
    const immediateText = immediate ? ` Immediate overdue repayment: ${immediate}.` : "";
    setMessage(`Borrowed ${formatGold(principal)} gold. Repay ${formatGold(response.loan.repayment)} within ${response.loan.roundsLeft} rounds.${extText}${immediateText}`, "success");
    resetMultiplierBoard();
    elements.multiplierCaption.textContent = "Place a bet to start the next round.";
    elements.holdButtonTitle.textContent = "HOLD TO START";
    setRoundStatus("LOAN TAKEN");
    elements.holdButton.focus();
  } catch (error) {
    try { await refreshState(); } catch { /* Keep last known state visible. */ }
    // Set after the refresh: it can reopen the "No gold left" dialog, which clears the error line.
    setDialogError(error.message || "The loan request failed.");
  } finally {
    game.loanPending = false;
    updateUI();
    closeLoanModal();
  }
}

function setResetButtonsDisabled(disabled) {
  const { newGameButton, newGameConfirmButton, newGameCancelButton } = dialogs.elements;
  for (const button of [newGameButton, newGameConfirmButton, newGameCancelButton]) button.disabled = disabled;
}

async function startNewGame() {
  if (!game.ready || game.resetPending || game.activeRound || game.pendingStart) return;
  game.resetPending = true;
  setResetButtonsDisabled(true);
  try {
    const reset = await api("/api/game/reset", { method: "POST", body: {}, idempotencyKey: newIdempotencyKey() });
    saveLastReveal(reset.revealed);
    updateCommitment(reset);
    applyState(reset.state, reset.profile);
    dialogs.closeAll();
    dialogs.resetBankruptcy();
    elements.betInput.value = "88";
    elements.multiplier.classList.remove("live");
    resetMultiplierBoard();
    elements.multiplierCaption.textContent = "Hold to start. Release to cash out.";
    elements.holdButtonTitle.textContent = "HOLD TO START";
    setRoundStatus("READY");
    await registerClientSeed();
    setMessage(`New seed batch started. Batch ${reset.revealed.epoch} is now available to verify.`, "success");
    updateUI();
    renderFairness();
    elements.holdButton.focus();
  } catch (error) {
    setDialogError(error.message || "Couldn't start a new game on the server.");
  } finally {
    game.resetPending = false;
    setResetButtonsDisabled(false);
    updateUI();
  }
}

async function verifyRevealedFairness() {
  if (!game.ready) return;
  elements.verifyFairnessButton.disabled = true;
  elements.verifyFairnessStatus.className = "fairness-verification";
  elements.verifyFairnessStatus.textContent = "Checking past rounds…";
  try {
    const report = await verifyFairnessHistory(api, (message) => {
      elements.verifyFairnessStatus.textContent = message;
    }, loadSeenSeeds());
    const { verifiedSeeds, verifiedRounds, pendingRounds, uncomparedSeeds, failures } = report;
    if (failures.length) {
      elements.verifyFairnessStatus.textContent = `VERIFICATION FAILED (${failures.length} issue(s)): ${failures.slice(0, 5).join("; ")}${failures.length > 5 ? "; more issues omitted" : ""}`;
      elements.verifyFairnessStatus.classList.add("is-error");
    } else if (!verifiedSeeds) {
      elements.verifyFairnessStatus.textContent = `No seed has been revealed yet. ${pendingRounds} round(s) can be checked after you start a new game.`;
    } else {
      const uncompared = uncomparedSeeds ? ` ${uncomparedSeeds} batch(es) not compared: this browser didn't save their commitment before play.` : "";
      elements.verifyFairnessStatus.textContent = `PASS · ${verifiedSeeds} seed batch(es), ${verifiedRounds} round(s) checked. ${pendingRounds} current round(s) await seed reveal.${uncompared}`;
      elements.verifyFairnessStatus.classList.add("is-success");
    }
  } catch (error) {
    elements.verifyFairnessStatus.textContent = `Couldn't verify the complete history: ${error.message}`;
    elements.verifyFairnessStatus.classList.add("is-error");
  } finally {
    elements.verifyFairnessButton.disabled = false;
  }
}

// Input controls are only for selecting a stake; the server validates it again.
elements.betInput.addEventListener("input", () => {
  const bet = getBet();
  if (bet !== null) {
    elements.betNote.textContent = "The server validates and deducts your stake.";
    elements.betNote.classList.remove("error");
  } else if (elements.betInput.value !== "") {
    elements.betNote.textContent = `Enter a whole number between 1 and ${formatGold(game.balance)}.`;
    elements.betNote.classList.add("error");
  }
});

elements.maxButton.addEventListener("click", () => {
  elements.betInput.value = String(game.balance);
  elements.betInput.dispatchEvent(new Event("input"));
});

quickBetButtons.forEach((button) => {
  button.addEventListener("click", () => {
    const fraction = Number(button.dataset.fraction);
    const amount = Math.max(1, Math.floor(game.balance * fraction));
    elements.betInput.value = String(amount);
    elements.betInput.dispatchEvent(new Event("input"));
  });
});

// Suppress mobile text selection/context menus on the hold surface. CSS also disables
// selection on descendants for Safari's touch-selection behavior.
for (const eventName of ["selectstart", "contextmenu", "dragstart"]) {
  elements.holdButton.addEventListener(eventName, (event) => event.preventDefault());
}

// Capture starts on pointerdown; network settlement is asynchronous and server-authoritative.
elements.holdButton.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  event.preventDefault();
  if (game.activeRound) {
    retakeReleasedHold("pointer", event.pointerId);
    return;
  }
  void startRound("pointer", event.pointerId);
  if (game.pendingStart && game.holdSource === "pointer" && elements.holdButton.setPointerCapture) {
    try { elements.holdButton.setPointerCapture(event.pointerId); } catch { /* window release handlers are the fallback */ }
  }
});

window.addEventListener("pointerup", (event) => releaseHold("pointer", event.pointerId));
window.addEventListener("pointercancel", (event) => releaseHold("pointer", event.pointerId));
elements.holdButton.addEventListener("lostpointercapture", (event) => releaseHold("pointer", event.pointerId));
elements.holdButton.addEventListener("keydown", (event) => {
  if (event.code !== "Space" && event.code !== "Enter") return;
  event.preventDefault();
  if (!event.repeat && game.activeRound) retakeReleasedHold("keyboard", event.code);
  if (!event.repeat && !game.activeRound && !game.pendingStart) void startRound("keyboard", event.code);
});
window.addEventListener("keyup", (event) => {
  if (event.code === "Space" || event.code === "Enter") releaseHold("keyboard", event.code);
});
window.addEventListener("blur", releaseAnyHold);
// Side-by-side windows stay visible, so switching between them only fires focus.
window.addEventListener("focus", () => void refreshOnReturn());
window.addEventListener("pagehide", releaseAnyHold);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    releaseAnyHold();
    stopStatusPolling();
  } else {
    connectRoundEvents();
    void refreshOnReturn();
    if (game.activeRound) {
      // Reconcile immediately after backgrounding; WebSocket terminal events provide the
      // low-latency path, while status polling remains the resilience fallback.
      void pollRoundStatus().finally(() => { if (game.activeRound) scheduleStatusPoll(); });
    }
  }
});

elements.acceptDefeatButton.addEventListener("click", () => {
  if (game.gameOver) void startNewGame();
  else void acceptDefeat();
});
elements.bankLoanButton.addEventListener("click", openLoanModal);
elements.loanCloseButton.addEventListener("click", closeLoanModal);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && dialogs.elements.loanModal.matches(":modal")) closeLoanModal();
  if (event.key === "Escape" && dialogs.elements.newGameModal.matches(":modal") && !game.resetPending) dialogs.closeNewGameConfirm();
});
loanOptionButtons.forEach((button) => {
  button.addEventListener("click", () => void takeLoan(Number(button.dataset.loan)));
});
elements.newGameButton.addEventListener("click", () => void startNewGame());
elements.openNewGameButton.addEventListener("click", dialogs.showNewGameConfirm);
dialogs.elements.newGameCancelButton.addEventListener("click", dialogs.closeNewGameConfirm);
dialogs.elements.newGameConfirmButton.addEventListener("click", () => void startNewGame());
elements.copyCommitmentButton.addEventListener("click", async () => {
  if (!game.commitment) return;
  try {
    await navigator.clipboard.writeText(game.commitment);
    elements.fairnessMessage.textContent = "Commitment copied.";
  } catch {
    elements.fairnessMessage.textContent = "Clipboard access was blocked. Select and copy the commitment text manually.";
  }
});
elements.verifyFairnessButton.addEventListener("click", () => void verifyRevealedFairness());

async function boot(attempt = 0) {
  game.initializing = true;
  if (attempt) setRoundStatus("READY");
  else game.lastReveal = loadSavedLastReveal();
  renderFairness();
  updateUI();
  try {
    await initializeBackend();
    game.initializing = false;
    updateUI();
  } catch (error) {
    game.initializing = false;
    game.ready = false;
    elements.holdButton.disabled = true;
    elements.betInput.disabled = true;
    setRoundStatus("OFFLINE");
    // Without a configured backend URL there is nothing to retry.
    const retrySeconds = API_BASE ? Math.min(30, 2 ** (attempt + 1)) : null;
    setMessage(`Couldn't connect to the game server: ${error.message}${retrySeconds ? ` Retrying in ${retrySeconds}s.` : ""}`, "danger");
    elements.fairnessMessage.textContent = "Backend connection failed. The game is paused rather than falling back to local randomness.";
    updateUI();
    if (retrySeconds) setTimeout(() => void boot(attempt + 1), retrySeconds * 1000);
  }
}

initGalaxyCanvas();
void boot();
