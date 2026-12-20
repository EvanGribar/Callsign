export async function syncCart(fetchFn: () => Promise<void>) {
  try {
    await fetchFn();
  } catch (err) {
    // callsign:failure[user-facing] APP-26A1D92F Cart sync failed
    return { error: "Could not sync cart" };
  }
}

export async function flushMetrics(sendFn: () => Promise<void>) {
  try {
    await sendFn();
  } catch (err) {
    // callsign:failure[internal] APP-912ACC73 Metrics flush failed
    console.error("metrics flush failed", err);
  }
}

export async function loadRecommendations(loadFn: () => Promise<string[]>) {
  try {
    return await loadFn();
  } catch (err) {
    console.error("recommendations failed", err);
    return [];
  }
}
