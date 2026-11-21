export const retryTransaction = async (fn, maxAtempts = 3) => {
  let lastError;
  for (let atempt = 1; atempt <= maxAtempts; atempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const isRetryable =
        error.code === "P2034" ||
        error.message?.includes("could not serialize") ||
        error.message?.includes("could not obtain lock") ||
        error.message?.includes("deadlock detected");
      if (!isRetryable) throw error;
      if (atempt === maxAtempts) continue;
      const delay = 50 * atempt;
      await new Promise((res) => setTimeout(res, delay));
    }
  }
  throw lastError;
};
