// Rounds cash out by themselves here, so a higher crash point is never reached.
const MAX_MULTIPLIER = 10;

export function isHex32Bytes(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

export function isHouseEdge(value) {
  return Number.isInteger(value) && value >= 0 && value <= 10;
}

export function indexFairnessRecords(seeds, rounds, houseEdgePercent = 1) {
  const failures = [];
  const seedsByEpoch = new Map();
  for (const seed of seeds) {
    const epoch = seed?.epoch;
    if (!Number.isSafeInteger(epoch) || epoch < 1 || seedsByEpoch.has(epoch)) {
      failures.push(`Invalid or duplicate seed epoch: ${epoch}`);
      continue;
    }
    seedsByEpoch.set(epoch, seed);
    if (!isHex32Bytes(seed.commitment) || (seed.revealed_seed != null && !isHex32Bytes(seed.revealed_seed))) {
      failures.push(`Seed epoch ${epoch}: invalid commitment or revealed seed format`);
    }
  }

  const nonces = new Set();
  const roundRecords = [];
  for (const round of rounds) {
    const id = round?.id || "(missing round ID)";
    const seed = seedsByEpoch.get(round?.epoch);
    if (!seed) {
      failures.push(`Round ${id}: no seed record for epoch ${round?.epoch}`);
      continue;
    }
    const edge = round.edge_percent ?? houseEdgePercent;
    if (typeof round.id !== "string" || !round.id || typeof round.client_seed !== "string" ||
        !Number.isSafeInteger(round.nonce) || round.nonce < 1 || !isHouseEdge(edge) ||
        !["running", "busted", "cashed_out"].includes(round.status)) {
      failures.push(`Round ${id}: invalid round record`);
      continue;
    }
    const nonceKey = `${round.epoch}:${round.nonce}`;
    if (nonces.has(nonceKey)) {
      failures.push(`Round ${id}: duplicate nonce ${round.nonce} in epoch ${round.epoch}`);
      continue;
    }
    nonces.add(nonceKey);
    if (seed.revealed_seed != null && (round.status === "running" || round.crash_point == null)) {
      failures.push(`Round ${id}: revealed batch has an unsettled round`);
      continue;
    }
    const highestPayout = round.stake * Math.min(round.crash_point, MAX_MULTIPLIER);
    if (round.status === "busted" ? round.crash_point > MAX_MULTIPLIER || round.payout > 0 : round.payout > highestPayout) {
      failures.push(`Round ${id}: result doesn't match its crash point`);
    }
    roundRecords.push({ round, seed, edge });
  }

  // The server numbers the rounds of each epoch 1, 2, 3 without skipping any.
  for (const { round } of roundRecords) {
    if (round.nonce > 1 && !nonces.has(`${round.epoch}:${round.nonce - 1}`)) {
      failures.push(`Seed epoch ${round.epoch}: round ${round.nonce - 1} is missing`);
    }
  }

  return { seedsByEpoch, roundRecords, failures };
}
