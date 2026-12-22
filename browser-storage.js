export function readStoredSession(localStore, key) {
  try {
    const value = localStore.getItem(key);
    const parsed = value ? JSON.parse(value) : null;
    return parsed && typeof parsed.token === "string" && typeof parsed.sessionId === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export function readLastReveal(localStore, key) {
  try {
    const value = localStore.getItem(key);
    const reveal = value ? JSON.parse(value) : null;
    return reveal && reveal.serverSeed && reveal.commitment ? reveal : null;
  } catch {
    return null;
  }
}

export function readSeenSeeds(localStore, key, sessionId) {
  try {
    const parsed = JSON.parse(localStore.getItem(key));
    return parsed?.sessionId === sessionId && parsed.seeds ? parsed.seeds : {};
  } catch {
    return {};
  }
}

// The first values seen for an epoch are kept, so a later reply can't replace them.
export function rememberSeenSeed(localStore, key, sessionId, epoch, seen) {
  const seeds = readSeenSeeds(localStore, key, sessionId);
  if (seeds[epoch]) return;
  storeJson(localStore, key, { sessionId, seeds: { ...seeds, [epoch]: seen } });
}

export function rememberLastRound(localStore, key, sessionId, { epoch, nonce }) {
  const seeds = readSeenSeeds(localStore, key, sessionId);
  // A replayed start can arrive after another tab has played a later round.
  if (!seeds[epoch] || seeds[epoch].lastRound >= nonce) return;
  storeJson(localStore, key, { sessionId, seeds: { ...seeds, [epoch]: { ...seeds[epoch], lastRound: nonce } } });
}

export function rememberShownResult(localStore, key, sessionId, { epoch, nonce }, result) {
  const seeds = readSeenSeeds(localStore, key, sessionId);
  if (!seeds[epoch]) return;
  const results = { ...seeds[epoch].results, [nonce]: result };
  storeJson(localStore, key, { sessionId, seeds: { ...seeds, [epoch]: { ...seeds[epoch], results } } });
}

export function storeJson(localStore, key, value) {
  localStore.setItem(key, JSON.stringify(value));
}
