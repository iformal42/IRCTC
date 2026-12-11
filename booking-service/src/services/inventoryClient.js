import axios from "axios";
import config from "../config/index.js";
import logger from "../config/logger.js";
const client = axios.create({
  baseURL: config.INVENTORY_SERVICE_URL,
  timeout: 1000,
  headers: {
    "Content-Type": "application/json",
    "x-internal-service-key": config.INTERNAL_SERVICE_KEY,
  },
});

const withRetry = async (fn, retries = 3) => {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status = error.response?.status;

      if (status && status >= 400 && status < 500) throw error;
      if (attempt === retries) continue;
      const delay = 200 * Math.pow(2, attempt - 1);
      logger.warn(
        `Inventory client retry ${attempt}/${retries} after ${delay}ms`,
        {
          error: error.message,
        },
      );
      await new Promise((res) => setTimeout(res, delay));
    }
  }
  throw lastError;
};
const getAvailability = async (scheduleId) => {
  return withRetry(async () => {
    const { data } = await client.get(`schedules/${scheduleId}/availability`);
    return data.data;
  });
};
const getSeatAvailability = async (scheduleId, filters = {}) => {
  return withRetry(async () => {
    const params = {};
    if (filters.status) params.status = filters.status;
    if (filters.seatType) params.seatType = filters.seatType;
    if (filters.fromSeq) params.fromSeq = filters.fromSeq;
    if (filters.toSeq) params.toSeq = filters.toSeq;

    const { data } = await client.get(`schedules/${scheduleId}/seats`, {
      params,
    });

    return data.data;
  });
};
const holdSeats = async ({
  scheduleId,
  seatIds,
  userId,
  ttlSeconds,
  fromSeq,
  toSeq,
  bookingId,
}) => {
  return withRetry(async () => {
    const body = {
      scheduleId,
      seatIds,
      userId,
      ttlSeconds,
      fromSeq,
      toSeq,
      idempotencyKey: bookingId ? `hold:${bookingId}` : undefined,
    };
    const { data } = await client.post("/seats/lock", body);
    return data.data;
  });
};

const releaseSeats = async ({
  scheduleId,
  seatIds,
  userId,
  fromSeq,
  toSeq,
  bookingId,
}) => {
  return withRetry(async () => {
    const body = {
      scheduleId,
      seatIds,
      userId,
      fromSeq,
      toSeq,
      bookingId,
    };
    const { data } = await client.post("/seats/unlock", body);
    return data.data;
  });
};

const inventoryClient = {
  getAvailability,
  getSeatAvailability,
  holdSeats,
  releaseSeats,
};
export default inventoryClient;
