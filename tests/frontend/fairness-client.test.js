import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { verifyFairnessHistory } from "../../fairness-client.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const vector = JSON.parse(await readFile(resolve(root, "tools/fairness-test-vectors.json"), "utf8"));

function apiResponse(crashPoint = vector.crashPoint) {
  return {
    totalRounds: 1,
    totalSeeds: 1,
    houseEdgePercent: vector.edgePercent,
    seeds: [{ epoch: 1, commitment: vector.commitment, revealed_seed: vector.serverSeed }],
    rounds: [{ id: "known-round", epoch: 1, client_seed: vector.clientSeed,
      nonce: vector.nonce, edge_percent: vector.edgePercent, status: "busted", crash_point: crashPoint }]
  };
}

test("browser fairness verifier independently checks a valid supplied history", async () => {
  const report = await verifyFairnessHistory(async () => apiResponse());
  assert.equal(report.verifiedSeeds, 1);
  assert.equal(report.verifiedRounds, 1);
  assert.equal(report.failures.length, 0);
});

test("browser fairness verifier compares the history with the seeds saved before play", async () => {
  const saved = { commitment: vector.commitment, clientSeed: vector.clientSeed };
  const verify = seenSeeds => verifyFairnessHistory(async () => apiResponse(), undefined, seenSeeds);

  const matching = await verify({ 1: saved });
  assert.deepEqual(matching.failures, []);
  assert.equal(matching.uncomparedSeeds, 0);
  assert.equal((await verify({})).uncomparedSeeds, 1);

  for (const [seenSeeds, failure] of [
    [{ 1: { ...saved, commitment: "f".repeat(64) } }, /commitment differs/],
    [{ 1: { ...saved, clientSeed: "another-seed" } }, /client seed differs/],
    [{ 1: saved, 2: saved }, /epoch 2: missing/]
  ]) {
    const { failures } = await verify(seenSeeds);
    assert.equal(failures.length, 1);
    assert.match(failures[0], failure);
  }
});

test("browser fairness verifier reports rounds left out of the history", async () => {
  // The seed isn't revealed yet, so only the round numbers are checked.
  const verify = nonces => verifyFairnessHistory(async () => ({
    totalRounds: nonces.length, totalSeeds: 1, houseEdgePercent: vector.edgePercent,
    seeds: [{ epoch: 1, commitment: vector.commitment, revealed_seed: null }],
    rounds: nonces.map(nonce => ({ id: `round-${nonce}`, epoch: 1, client_seed: vector.clientSeed,
      nonce, edge_percent: vector.edgePercent, status: "busted", crash_point: 2 }))
  }), undefined, { 1: { commitment: vector.commitment, clientSeed: vector.clientSeed, lastRound: 3 } });

  assert.deepEqual((await verify([1, 2, 3])).failures, []);
  assert.deepEqual((await verify([1, 3])).failures, ["Seed epoch 1: round 2 is missing"]);
  assert.deepEqual((await verify([1, 2])).failures, ["Seed epoch 1: round 3 was played here but is missing"]);
});

test("browser fairness verifier compares each result with its crash point and with what was shown", async () => {
  // The seed isn't revealed yet, so the crash points themselves aren't checked.
  const verify = async (round, shown) => (await verifyFairnessHistory(async () => ({
    totalRounds: 1, totalSeeds: 1, houseEdgePercent: vector.edgePercent,
    seeds: [{ epoch: 1, commitment: vector.commitment, revealed_seed: null }],
    rounds: [{ id: "round", epoch: 1, nonce: 1, client_seed: vector.clientSeed, stake: 100, ...round }]
  }), undefined, { 1: { commitment: vector.commitment, clientSeed: vector.clientSeed, results: { 1: shown } } })).failures.join();
  const bust = crash_point => ({ status: "busted", crash_point, payout: 0 });
  const cashout = (crash_point, payout) => ({ status: "cashed_out", crash_point, payout });

  assert.equal(await verify(bust(10), { crashPoint: 10 }), "");
  assert.equal(await verify(cashout(13.93, 1000), { payout: 1000 }), "");
  assert.match(await verify(bust(13.93)), /doesn't match its crash point/);
  assert.match(await verify(cashout(2, 250)), /doesn't match its crash point/);
  assert.match(await verify(bust(5), { crashPoint: 1.2 }), /differs from the one shown/);
  assert.match(await verify(bust(5), { payout: 150 }), /differs from the one shown/);
});

test("browser fairness verifier reports a mismatching crash point", async () => {
  for (const crashPoint of [1.4, "invalid", "NaN", "Infinity"]) {
    const report = await verifyFairnessHistory(async () => apiResponse(crashPoint));
    assert.equal(report.verifiedSeeds, 1);
    assert.equal(report.verifiedRounds, 0);
    assert.match(report.failures.join(" "), /crash point mismatch/);
  }
});
