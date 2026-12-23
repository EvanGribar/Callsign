export async function syncCart(fetchFn: () => Promise<void>) {
  try {
    await fetchFn();
  } catch (err) {
    // callsign:failure[user-facing] APP-22FA11E3 Cart sync failed
    return { error: "Could not sync cart" };
  }
}

export async function flushMetrics(sendFn: () => Promise<void>) {
  try {
    await sendFn();
  } catch (err) {
    // callsign:failure[internal] APP-AD720CC8 Metrics flush failed
    console.error("metrics flush failed", err);
  }
}

export async function loadRecommendations(loadFn: () => Promise<string[]>) {
  try {
    return await loadFn();
  } catch (err) {
    // callsign:failure loadRecommendations: loadFn failed and was only logged
    console.error("recommendations failed", err);
    return [];
  }
}
