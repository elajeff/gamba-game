import { indexFairnessRecords, isHex32Bytes } from "./fairness-records.js";

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256HexUtf8(text) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return bytesToHex(digest);
}

export async function verifyFairnessHistory(api, onProgress = () => {}, seenSeeds = {}) {
  const pageSize = 100;
  const first = await api(`/api/fairness?limit=${pageSize}&roundOffset=0&seedOffset=0`);
  const totalRounds = Number(first.totalRounds ?? first.rounds?.length ?? 0);
  const totalSeeds = Number(first.totalSeeds ?? first.seeds?.length ?? 0);
  const rounds = [...(first.rounds || [])];
  const seeds = [...(first.seeds || [])];
  const totalPages = Math.max(totalRounds, totalSeeds);

  for (let offset = pageSize; offset < totalPages; offset += pageSize) {
    onProgress(`Loading records… ${offset.toLocaleString("en-US")} of ${totalPages.toLocaleString("en-US")}`);
    const roundOffset = Math.min(offset, totalRounds);
    const seedOffset = Math.min(offset, totalSeeds);
    const page = await api(`/api/fairness?limit=${pageSize}&roundOffset=${roundOffset}&seedOffset=${seedOffset}`);
    rounds.push(...(page.rounds || []));
    seeds.push(...(page.seeds || []));
  }
  if (rounds.length !== totalRounds || seeds.length !== totalSeeds) {
    throw new Error(`History pagination incomplete (loaded ${rounds.length}/${totalRounds} rounds and ${seeds.length}/${totalSeeds} seeds). Try again.`);
  }

  const { seedsByEpoch, roundRecords, failures } = indexFairnessRecords(seeds, rounds, first.houseEdgePercent);
  const verifiedKeys = new Map();
  let verifiedRounds = 0;
  let pendingRounds = 0;
  let uncomparedSeeds = 0;

  for (const [epoch, { lastRound }] of Object.entries(seenSeeds)) {
    if (!seedsByEpoch.has(Number(epoch))) failures.push(`Seed epoch ${epoch}: missing from the history`);
    else if (lastRound && !roundRecords.some(({ round }) => round.epoch === Number(epoch) && round.nonce === lastRound)) {
      failures.push(`Seed epoch ${epoch}: round ${lastRound} was played here but is missing`);
    }
  }

  for (const [epoch, seed] of seedsByEpoch) {
    const seen = seenSeeds[epoch];
    if (seen && seen.commitment !== seed.commitment) {
      failures.push(`Seed epoch ${epoch}: commitment differs from the one shown before play`);
      continue;
    }
    if (!isHex32Bytes(seed.revealed_seed) || !isHex32Bytes(seed.commitment)) continue;
    const expectedCommitment = await sha256HexUtf8(seed.revealed_seed);
    if (expectedCommitment !== seed.commitment.toLowerCase()) {
      failures.push(`Seed epoch ${epoch}: commitment mismatch`);
      continue;
    }
    const serverKey = await crypto.subtle.importKey("raw", hexToBytes(seed.revealed_seed), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    verifiedKeys.set(epoch, serverKey);
    if (!seen) uncomparedSeeds += 1;
  }

  for (const { round, seed, edge } of roundRecords) {
    const seen = seenSeeds[round.epoch];
    if (seen && seen.clientSeed !== round.client_seed) {
      failures.push(`Round ${round.id}: client seed differs from the one set before play`);
      continue;
    }
    const shown = seen?.results?.[round.nonce];
    const same = round.status === "busted" ? shown?.crashPoint === round.crash_point : shown?.payout === round.payout;
    if (shown && !same) {
      failures.push(`Round ${round.id}: result differs from the one shown when it was played`);
      continue;
    }
    if (seed.revealed_seed == null) {
      pendingRounds += 1;
      continue;
    }
    const serverKey = verifiedKeys.get(round.epoch);
    if (!serverKey) continue;
    const digest = new Uint8Array(await crypto.subtle.sign("HMAC", serverKey, new TextEncoder().encode(`${round.client_seed}:${round.nonce}`)));
    const first13 = bytesToHex(digest).slice(0, 13);
    const random52 = BigInt(`0x${first13}`);
    const denominator = 1n << 52n;
    const rtp = BigInt(100 - edge);
    let cents = (rtp * denominator) / (denominator - random52);
    if (cents < 100n) cents = 100n;
    if (cents > 100_000_000n) cents = 100_000_000n;
    const calculated = Number(cents) / 100;
    const recorded = Number(round.crash_point);
    if (!Number.isFinite(recorded) || Math.abs(calculated - recorded) > 1e-9) failures.push(`Round ${round.id}: crash point mismatch`);
    else verifiedRounds += 1;
  }

  return { verifiedSeeds: verifiedKeys.size, verifiedRounds, pendingRounds, uncomparedSeeds, failures };
}
