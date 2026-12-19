import { rmSync } from "node:fs";

export async function withCleanup(root, run, remove = rmSync) {
  let failed = false;
  try {
    return await run();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      remove(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch (error) {
      if (!failed) throw error;
      console.warn("Secondary cleanup failure", root, error.message);
    }
  }
}
