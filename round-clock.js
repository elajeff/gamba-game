// Clock helpers for the visible multiplier. The server remains authoritative for settlement.
export function estimateServerTime(serverTimeAnchor, performanceTimeAnchor, performanceNow, fallbackTime) {
  if (Number.isFinite(serverTimeAnchor) && Number.isFinite(performanceTimeAnchor)) {
    return serverTimeAnchor + (performanceNow - performanceTimeAnchor);
  }
  return fallbackTime;
}

export function nextServerTimeAnchor(serverTimeAnchor, performanceTimeAnchor, serverTime, receivedAt) {
  if (serverTime === null || serverTime === undefined || !Number.isFinite(Number(serverTime))) return null;

  const incoming = Number(serverTime);
  const projected = Number.isFinite(serverTimeAnchor) && Number.isFinite(performanceTimeAnchor)
    ? serverTimeAnchor + (receivedAt - performanceTimeAnchor)
    : null;

  return {
    serverTimeAnchor: projected === null ? incoming : Math.max(projected, incoming),
    performanceTimeAnchor: receivedAt
  };
}

export function calculateVisibleMultiplierCents(serverTime, roundStartedAt, growthCentsPerSecond, maxMultiplierCents) {
  const elapsedMs = Math.max(0, serverTime - Number(roundStartedAt));
  return Math.min(maxMultiplierCents, 100 + Math.floor(elapsedMs * growthCentsPerSecond / 1000));
}
