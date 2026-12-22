// DOM rendering helpers. The game controller supplies current state; this module never
// makes API requests or changes server-authoritative state.

// Run once, before anything looks up the loan rows or buttons.
export function createLoanElements(loans, formatGold) {
  const rows = document.getElementById("loan-availability");
  const options = document.getElementById("loan-options");
  const rowTemplate = document.getElementById("loan-row-template").content.firstElementChild;
  const optionTemplate = document.getElementById("loan-option-template").content.firstElementChild;
  const loanStatusElements = {};
  const loanOptionButtons = Object.entries(loans).map(([principal, loan]) => {
    const row = rowTemplate.cloneNode(true);
    row.querySelector("strong").textContent = `${formatGold(principal)} gold`;
    loanStatusElements[principal] = { status: row.querySelector(".loan-availability-state"), details: row.querySelector("small") };
    rows.append(row);

    const button = optionTemplate.cloneNode(true);
    const [amount, repayment] = button.querySelectorAll("strong");
    const [fee, rounds] = button.querySelectorAll(".loan-option-details span");
    button.dataset.loan = principal;
    amount.prepend(`${formatGold(principal)} `);
    repayment.textContent = `${formatGold(loan.repayment)} gold`;
    fee.textContent = `${Math.round((loan.repayment / principal - 1) * 100)}% fee`;
    rounds.textContent = `${loan.rounds} rounds`;
    options.append(button);
    return button;
  });
  return { loanOptionButtons, loanStatusElements };
}
export function createGameRenderer({
  elements,
  loanOptionButtons,
  quickBetButtons,
  loanStatusElements,
  loans,
  maxMultiplierCents,
  getGame,
  formatGold,
  formatSignedGold,
  hasUsedAllLoans,
  isUsableLoan,
  overdueTotal
}) {
  function setMessage(message, type = "") {
    elements.roundMessage.className = "round-message";
    if (type) elements.roundMessage.classList.add(type);
    elements.roundMessage.textContent = message;
  }

  function setRoundStatus(text, state = "") {
    elements.roundStatus.textContent = text;
    elements.roundStatus.classList.toggle("is-live", state === "live");
    elements.roundStatus.classList.toggle("is-busted", state === "busted");
  }

  function renderHistory(history) {
    const recent = [...(history || [])].reverse().slice(0, 10);
    elements.historyList.replaceChildren();
    if (!recent.length) {
      const empty = document.createElement("p");
      empty.className = "history-empty";
      empty.textContent = "Completed rounds will appear here.";
      elements.historyList.append(empty);
      return;
    }

    for (const item of recent) {
      const row = document.createElement("div");
      row.className = "history-item";
      const left = document.createElement("div");
      left.className = "history-left";
      const title = document.createElement("strong");
      const resultLabel = item.result === "BUSTED" ? "BUST" : item.result === "CASHED OUT" ? "CASH OUT" : String(item.result || "ROUND");
      title.textContent = `ROUND ${String(item.round).padStart(2, "0")} · ${resultLabel}`;
      const details = document.createElement("small");
      details.textContent = `${item.result === "BUSTED" ? "Crash" : "Cash-out"} x${Math.max(1, Number(item.multiplier) || 1).toFixed(2)} · Stake ${formatGold(item.stake)} · Payout ${formatGold(item.payout)}`;
      left.append(title, details);

      const repayments = Array.isArray(item.repayments) ? item.repayments : [];
      if (repayments.length) {
        const repayment = document.createElement("small");
        repayment.className = "history-loan-note";
        repayment.textContent = repayments.map((loan) => `${formatGold(loan.principal)} loan repaid ${formatGold(loan.repayment)}`).join(" · ");
        left.append(repayment);
      }

      const right = document.createElement("div");
      right.className = "history-right";
      const multiplier = document.createElement("span");
      multiplier.className = "history-multiplier";
      multiplier.textContent = `x${Math.max(0, Number(item.multiplier) || 0).toFixed(2)}`;
      const change = document.createElement("span");
      const net = Number(item.net) || 0;
      change.className = `history-change ${net >= 0 ? "positive" : "negative"}`;
      change.textContent = formatSignedGold(net);
      right.append(multiplier, change);
      row.append(left, right);
      elements.historyList.append(row);
    }
  }

  function renderProfile() {
    const profile = getGame().profile;
    const stats = profile.stats || {};
    const leaderboard = Array.isArray(profile.leaderboard) ? profile.leaderboard.slice(0, 5) : [];
    elements.statRounds.textContent = formatGold(stats.roundsPlayed || 0);
    elements.statWinRate.textContent = `${(Number(stats.winRate) || 0).toFixed(1)}%`;
    const net = Number(stats.netResult) || 0;
    elements.statNet.textContent = formatSignedGold(net);
    elements.statNet.classList.toggle("positive", net >= 0);
    elements.statNet.classList.toggle("negative", net < 0);
    elements.statBestMultiplier.textContent = Number(stats.bestMultiplier) > 0 ? `x${Number(stats.bestMultiplier).toFixed(2)}` : "—";
    elements.statStaked.textContent = formatGold(stats.totalStaked || 0);
    elements.statPayout.textContent = formatGold(stats.totalPayout || 0);
    elements.leaderboardList.replaceChildren();
    if (!leaderboard.length) {
      const empty = document.createElement("p");
      empty.className = "history-empty";
      empty.textContent = "Your best cash-outs will appear here.";
      elements.leaderboardList.append(empty);
      return;
    }
    leaderboard.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "leaderboard-item";
      const rank = document.createElement("span");
      rank.className = "leaderboard-rank";
      rank.textContent = `0${index + 1}`;
      const detail = document.createElement("div");
      detail.className = "leaderboard-detail";
      const title = document.createElement("strong");
      title.textContent = `x${Number(item.multiplier).toFixed(2)} · Batch ${item.epoch}, round ${item.round_number}`;
      const sub = document.createElement("small");
      sub.textContent = `Stake ${formatGold(item.stake)} · net ${formatSignedGold(item.net)}`;
      detail.append(title, sub);
      const payout = document.createElement("strong");
      payout.className = "leaderboard-payout";
      payout.textContent = `${formatGold(item.payout)} G`;
      row.append(rank, detail, payout);
      elements.leaderboardList.append(row);
    });
  }

  function updateLoanOptions() {
    const game = getGame();
    const canBorrow = game.ready && game.waitingForLoan && game.balance <= 0 && !game.gameOver && !game.activeRound;
    loanOptionButtons.forEach((button) => {
      const principal = Number(button.dataset.loan);
      const loan = loans[principal];
      const taken = Boolean(game.loansTaken[principal]);
      const activeLoan = game.activeLoans.some((item) => item.principal === principal);
      const repaid = Boolean(game.loansRepaid[principal]);
      const tier = button.querySelector(".loan-tier");
      button.disabled = !canBorrow || !isUsableLoan(principal) || game.loanPending;
      tier.textContent = activeLoan ? "ACTIVE LOAN" : repaid ? "REPAID" : taken ? "USED THIS GAME"
        : isUsableLoan(principal) ? loan.tier : "TOO SMALL";
    });

    Object.keys(loans).forEach((key) => {
      const principal = Number(key);
      const loan = loans[principal];
      const { status, details } = loanStatusElements[key];
      const activeLoan = game.activeLoans.find((item) => item.principal === principal);
      const taken = Boolean(game.loansTaken[principal]);
      const repaid = Boolean(game.loansRepaid[principal]);
      status.textContent = activeLoan ? "ACTIVE" : repaid ? "REPAID" : taken ? "USED"
        : isUsableLoan(principal) ? "AVAILABLE" : "TOO SMALL";
      status.classList.toggle("is-active", Boolean(activeLoan));
      status.classList.toggle("is-used", taken && !activeLoan && !repaid);
      status.classList.toggle("is-repaid", repaid);
      if (activeLoan) details.textContent = `Repay ${formatGold(activeLoan.repayment)} · ${activeLoan.roundsLeft} ${activeLoan.roundsLeft === 1 ? "round" : "rounds"} left`;
      else if (repaid) details.textContent = `Repaid ${formatGold(loan.repayment)} gold`;
      else details.textContent = `Repay ${formatGold(loan.repayment)} · ${loan.rounds}-round deadline`;
    });

    const allTaken = hasUsedAllLoans();
    const due = overdueTotal();
    if (allTaken) elements.loanWarning.textContent = "All three loans have been used in this game.";
    else if (due) elements.loanWarning.textContent = `${formatGold(due)} gold is overdue and comes out of your next loan straight away.`;
    else if (game.activeLoans.length) elements.loanWarning.textContent = "Another loan adds half the nearest deadline, rounded up, to your existing deadlines and the new one.";
    else elements.loanWarning.textContent = "Larger loans have higher fees and shorter deadlines.";
    elements.bankLoanButton.disabled = !canBorrow || !Object.keys(loans).some(isUsableLoan) || game.loanPending;
  }

  function updateMultiplierDisplay() {
    const game = getGame();
    const shownMultiplier = (game.multiplierCents / 100).toFixed(2);
    elements.multiplier.textContent = `x${shownMultiplier}`;
    elements.meterTrack.setAttribute("aria-valuenow", shownMultiplier);
    const progress = ((game.multiplierCents - 100) / (maxMultiplierCents - 100)) * 100;
    elements.meterFill.style.width = `${progress}%`;
    elements.meterTrack.classList.toggle("busted", elements.multiplier.classList.contains("busted"));
  }

  function updateUI() {
    const game = getGame();
    elements.balance.textContent = formatGold(game.balance);
    elements.betInput.max = String(game.balance);
    updateMultiplierDisplay();
    if (game.activeLoans.length) {
      const due = game.activeLoans.reduce((sum, loan) => sum + loan.repayment, 0);
      const nearest = Math.min(...game.activeLoans.map((loan) => loan.roundsLeft));
      elements.loanStatus.textContent = `${game.activeLoans.length} ACTIVE`;
      elements.loanDescription.textContent = `Outstanding: ${formatGold(due)} gold`;
      elements.loanRounds.textContent = `${nearest} ${nearest === 1 ? "round" : "rounds"} to deadline`;
    } else {
      elements.loanStatus.textContent = Object.values(game.loansRepaid).some(Boolean) ? "REPAID" : "NONE";
      elements.loanDescription.textContent = "No active loans";
      elements.loanRounds.textContent = "—";
    }
    const active = Boolean(game.activeRound);
    const canPlay = game.ready && !game.gameOver && !game.waitingForLoan && game.balance > 0 && !game.pendingStart && !game.initializing;
    elements.holdButton.disabled = !game.ready || game.initializing || game.recoveredRound || (!active && (game.gameOver || game.waitingForLoan || game.balance <= 0));
    elements.betInput.disabled = !canPlay || active;
    elements.maxButton.disabled = !canPlay || active;
    quickBetButtons.forEach((button) => { button.disabled = !canPlay || active; });
    elements.openNewGameButton.disabled = !game.ready || active || Boolean(game.pendingStart);
    updateLoanOptions();
  }

  return { setMessage, setRoundStatus, renderHistory, renderProfile, updateLoanOptions, updateMultiplierDisplay, updateUI };
}
