// Session statistics and the top-five leaderboard are read/written separately from the
// round lifecycle so their SQL can be reviewed without navigating settlement code.
export function recordSettledRound(sql, round, item) {
  const wins = item.payout > item.stake ? 1 : 0;
  const losses = item.payout < item.stake ? 1 : 0;
  const pushes = item.payout === item.stake ? 1 : 0;
  const scoreMultiplier = item.result === "CASHED OUT" ? item.multiplier : 0;

  sql.exec(`UPDATE session_stats SET
      rounds_played=rounds_played+1,
      wins=wins+?,
      losses=losses+?,
      pushes=pushes+?,
      total_staked=total_staked+?,
      total_payout=total_payout+?,
      net_result=net_result+?,
      best_multiplier=MAX(best_multiplier,?),
      best_payout=MAX(best_payout,?),
      updated_at=?
    WHERE id=1`,
  wins, losses, pushes, item.stake, item.payout, item.net, scoreMultiplier, item.payout, item.at);

  // Busts and zero payouts never reach the leaderboard.
  if (item.result !== "CASHED OUT" || item.payout <= 0) return;

  sql.exec(`INSERT OR IGNORE INTO personal_bests
    (round_id,epoch,round_number,stake,payout,multiplier,net,result,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`, round.id, round.epoch, item.round, item.stake, item.payout,
  item.multiplier, item.net, item.result, item.at);
  sql.exec(`DELETE FROM personal_bests WHERE round_id NOT IN (
    SELECT round_id FROM personal_bests ORDER BY payout DESC, multiplier DESC, created_at ASC LIMIT 5
  )`);
}

// For a repayment made while borrowing, which belongs to no round.
export function recordLoanFees(sql, fees, now) {
  sql.exec("UPDATE session_stats SET net_result=net_result-?,updated_at=? WHERE id=1", fees, now);
}

export function readProfileData(sql) {
  const row = sql.exec("SELECT * FROM session_stats WHERE id=1").toArray()[0] || {};
  const rounds = Number(row.rounds_played || 0);
  const stats = {
    roundsPlayed: rounds,
    wins: Number(row.wins || 0),
    losses: Number(row.losses || 0),
    pushes: Number(row.pushes || 0),
    totalStaked: Number(row.total_staked || 0),
    totalPayout: Number(row.total_payout || 0),
    netResult: Number(row.net_result || 0),
    bestMultiplier: Number(row.best_multiplier || 0),
    bestPayout: Number(row.best_payout || 0),
    winRate: rounds ? (Number(row.wins || 0) / rounds) * 100 : 0
  };
  const leaderboard = sql.exec(`SELECT epoch,round_number,stake,payout,multiplier,net,result,created_at
    FROM personal_bests ORDER BY payout DESC,multiplier DESC,created_at ASC LIMIT 5`).toArray();
  return { stats, leaderboard };
}
