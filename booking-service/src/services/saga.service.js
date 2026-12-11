import logger from "../config/logger.js";
import prisma from "../config/prisma.js";
import inventoryClient from "./inventoryClient.js";

async function executeHoldSeats(data) {
  const { booking, sortedSeats, ttl, fromSeq, toSeq } = data;

  const sagaLog = await prisma.sagaLog.create({
    data: {
      bookingId: booking.id,
      step: "HOLD_SEATS",
      status: "PENDING",
      request: {
        scheduleId: booking.scheduleId,
        seatId: sortedSeats,
        ttlSeconds: ttl,
        fromSeq,
        toSeq,
        userId: booking.userId,
      },
    },
  });
  try {
    const response = await inventoryClient.holdSeats({
      scheduleId: booking.scheduleId,
      userId: booking.userId,
      fromSeq,
      toSeq,
      seatIds: sortedSeats,
      ttlSeconds: ttl,
      bookingId: booking.id,
    });
    await prisma.sagaLog.update({
      data: {
        status: "COMPLETED",
        response: response,
      },
      where: { id: sagaLog.id },
    });

    await prisma.booking.update({
      where: { id: booking.id },
      data: { status: "SEATS_HELD" },
    });
    return response;
  } catch (error) {
    const errorMsg = error.response?.data?.message || error.message;
    await prisma.sagaLog.update({
      data: {
        status: "FAILED",
        error: errorMsg,
      },
      where: { id: sagaLog.id },
    });
    throw error;
  }
}
const componsateHoldSeats = async (booking, seatIds) => {
  try {
    await inventoryClient.releaseSeats({
      scheduleId: booking.scheduleId,
      seatIds,
      userId: booking.userId,
      fromSeq: booking.fromSeq,
      toSeq: booking.toSeq,
      bookingId: booking.id,
    });
    await prisma.sagaLog.updateMany({
      where: { bookingId: booking.id, status: "COMPLETED", step: "HOLD_SEATS" },
      data: { status: "COMPENSATED" },
    });
  } catch (error) {
    logger.error(`Failed to compensate HOLD_SEATS for booking ${booking.id}`, {
      error: error.message,
    });
  }
};
async function compensateAll(booking, seatIds) {
  const sagaLogs = await prisma.sagaLog.findMany({
    where: {
      bookingId: booking.id,
      status: "COMPLETED",
      //   seatId: { in: seatIds },
    },
    orderBy: { createdAt: "desc" },
  });
  for (const log of sagaLogs) {
    switch (log.step) {
      case "HOLD_SEATS":
        await componsateHoldSeats(booking, seatIds);
        break;
      case "CREATE_PAYMENT":
        break;
      case "CONFIRM_SEATS":
        break;

      default:
        break;
    }
  }
}
async function executeCreatePayment(booking) {
  // Implement the logic to create a payment order using the payment service after some time
}
export const saga = {
  executeHoldSeats,
  compensateAll,
  executeCreatePayment,
};
