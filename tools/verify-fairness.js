#!/usr/bin/env node
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { indexFairnessRecords, isHex32Bytes, isHouseEdge } from "../fairness-records.js";

const MAX_CRASH_CENTS = 100_000_000;

function crashPointFromDigest(digestHex, edgePercent) {
  // This intentionally uses Node's crypto and a separately written formula instead
  // of importing the Worker implementation, making it a useful independent check.
  const first52Bits = BigInt(`0x${digestHex.slice(0, 13)}`);
  const range = 1n << 52n;
  const returnToPlayerPercent = BigInt(Math.round(100 - edgePercent));
  let cents = (returnToPlayerPercent * range) / (range - first52Bits);
  if (cents < 100n) cents = 100n;
  if (cents > BigInt(MAX_CRASH_CENTS)) cents = BigInt(MAX_CRASH_CENTS);
  return Number(cents) / 100;
}

export function calculateRoundOutcome(serverSeedHex, round, edgePercent = 1) {
  if (!isHex32Bytes(serverSeedHex)) throw new Error("Server seed must be exactly 32 bytes encoded as hexadecimal.");
  if (typeof round?.client_seed !== "string" || !Number.isSafeInteger(Number(round.nonce)) || Number(round.nonce) < 1) {
    throw new Error("Round must contain a client_seed and a positive integer nonce.");
  }
  if (!isHouseEdge(edgePercent)) {
    throw new Error("House edge must be an integer between 0 and 10 percent.");
  }
  const digest = createHmac("sha256", Buffer.from(serverSeedHex, "hex"))
    .update(`${round.client_seed}:${Number(round.nonce)}`, "utf8")
    .digest("hex");
  return { digest, crashPoint: crashPointFromDigest(digest, edgePercent) };
}

export function verifyFairnessData(data) {
  if (!data || !Array.isArray(data.seeds) || !Array.isArray(data.rounds)) {
    return {
      passed: false,
      complete: false,
      verifiedSeeds: 0,
      verifiedRounds: 0,
      pendingSeeds: 0,
      pendingRounds: 0,
      failures: ["Input must be a JSON object with seeds and rounds arrays."]
    };
  }

  const { seedsByEpoch, roundRecords, failures } = indexFairnessRecords(data.seeds, data.rounds, data.houseEdgePercent);
  const verifiedEpochs = new Set();
  let pendingSeeds = 0;
  let verifiedRounds = 0;
  let pendingRounds = 0;

  for (const [epoch, seed] of seedsByEpoch) {
    if (seed.revealed_seed == null) {
      pendingSeeds += 1;
      continue;
    }
    if (!isHex32Bytes(seed.revealed_seed) || !isHex32Bytes(seed.commitment)) continue;
    const actualCommitment = createHash("sha256").update(seed.revealed_seed, "utf8").digest("hex");
    if (actualCommitment !== seed.commitment.toLowerCase()) {
      failures.push(`Seed epoch ${epoch}: commitment mismatch`);
      continue;
    }
    verifiedEpochs.add(epoch);
  }

  for (const { round, seed, edge } of roundRecords) {
    if (seed.revealed_seed == null) {
      pendingRounds += 1;
      continue;
    }
    if (!verifiedEpochs.has(round.epoch)) continue;
    const calculated = calculateRoundOutcome(seed.revealed_seed, round, edge).crashPoint;
    const recorded = Number(round.crash_point);
    if (!Number.isFinite(recorded) || Math.abs(calculated - recorded) > 1e-9) {
      failures.push(`Round ${round.id}: crash point mismatch (recorded ${String(round.crash_point)}, calculated ${calculated.toFixed(2)}).`);
      continue;
    }
    verifiedRounds += 1;
  }

  return {
    passed: failures.length === 0,
    complete: failures.length === 0 && pendingSeeds === 0 && pendingRounds === 0,
    verifiedSeeds: verifiedEpochs.size,
    verifiedRounds,
    pendingSeeds,
    pendingRounds,
    failures
  };
}

async function main(args) {
  if (args.length !== 1 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write("Usage: node tools/verify-fairness.js <fairness-export.json>\n\nInput JSON must contain the combined seeds and rounds arrays returned by /api/fairness. See docs/fairness-verification.md.\n");
    process.exitCode = args.length === 1 ? 0 : 1;
    return;
  }
  let data;
  try {
    data = JSON.parse(await readFile(args[0], "utf8"));
  } catch (error) {
    console.error(`Could not read valid JSON from ${args[0]}: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const report = verifyFairnessData(data);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.passed) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
