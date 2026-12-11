import config from "../config/index.js";
import logger from "../config/logger.js";
import prisma from "../config/prisma.js";
import inventoryProducer from "../kafka/producer/inventory.producer.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../utils/error.js";
import { retryTransaction } from "../utils/retryTransaction.js";

const createSheduleEventKey = (sheduleId) => `SHEDULEP_CREATE:${sheduleId}`;
const cancelSheduleEventKey = (sheduleId) => `SHEDULEP_CANCEL:${sheduleId}`;

const enqueueSeatAvailabilty = async ({ scheduleId, data }) => {
  try {
    await inventoryProducer.publishSeatAvailabiltyUpdated({
      scheduleId,
      trainId: data.trainId,
      availableSeats: data.counts.available,
      locked: data.counts.locked,
      booked: data.counts.booked,
    });
  } catch (error) {
    logger.error(
      `Failed to publish availablity event for scheduleId:${scheduleId},\n Error:${error?.message}  `,
    );
  }
};
const initializeInventory = async (scheduleEvent) => {
  console.dir(scheduleEvent, { depth: null, colors: true });
  const { id, train, seats, schedule, route } = scheduleEvent.data;
  const scheduleId = id;
  const trainId = train.id;
  const { departureDate, status } = schedule;
  const totalSeats = seats ? seats.length : 0;

  if (!scheduleId || !totalSeats) {
    logger.error(
      `Invalid schedule event data: ${JSON.stringify(scheduleEvent.data)}`,
    );
    return;
  }

  const eventKey = createSheduleEventKey(scheduleId);

  const idempotencyCheck = await prisma.idempotencyRecord.findUnique({
    where: { eventKey },
  });

  if (idempotencyCheck) {
    logger.info(
      `Idempotency check passed for schedule ${scheduleId}. Skipping inventory initialization.`,
    );
    return;
  }

  await prisma.$transaction(async (tx) => {
    const schedule = await tx.scheduleInventory.create({
      data: {
        scheduleId,
        trainId,
        trainNumber: train.trainNumber,
        trainName: train.trainName,
        departureDate: new Date(departureDate),
        status: "ACTIVE",
        available: totalSeats,
        totalSeats,
        locked: 0,
        booked: 0,
      },
    });

    const seatData = seats.map((seat) => ({
      scheduleInventoryId: schedule.id,
      scheduleId,
      seatId: seat.id,
      seatType: seat.seatType,
      seatNumber: seat.seatNumber,
      price: seat.price,
      status: "AVAILABLE",
    }));

    await tx.seatInventory.createMany({
      data: seatData,
    });

    if (route && route.length > 0) {
      const routeStopData = route.map((routeStation) => ({
        scheduleId,
        stationId: routeStation.stationId,
        stationName: routeStation.station.name,
        stationCode: routeStation.station.code,
        sequenceNumber: routeStation.sequenceNumber,
      }));
      await tx.scheduleRoute.createMany({
        data: routeStopData,
      });
    }

    await tx.idempotencyRecord.create({
      data: { eventKey },
    });
  });
  logger.info(
    `Inventory initialized for schedule ${scheduleId} with ${totalSeats} seats.`,
  );
  await inventoryProducer
    .publishSeatAvailabiltyUpdated({
      scheduleId,
      trainId,
      availableSeats: totalSeats,
      locked: 0,
      booked: 0,
    })
    .catch((error) => {
      logger.error(
        `Failed to publish seat availability update for schedule ${scheduleId}`,
        { error },
      );
    });
};
export const canIScheduleInventory = async (scheduleCancelData) => {
  const { id, train, seats, schedule } = scheduleCancelData;
  const scheduleId = id;
  if (!scheduleId) {
    logger.error(
      `Invalid schedule cancel data: ${JSON.stringify(scheduleCancelData)}`,
    );
    return;
  }
  const eventKey = cancelSheduleEventKey(scheduleId);
  const idempotencyCheck = await prisma.idempotencyRecord.findUnique({
    where: { eventKey },
  });

  if (idempotencyCheck) {
    logger.info(
      `Idempotency check passed for schedule ${scheduleId}. Skipping inventory cancellation.`,
    );
    return;
  }
  const scheduleInventory = await prisma.scheduleInventory.findUnique({
    where: { scheduleId },
  });

  if (!scheduleInventory) {
    logger.error(
      `No inventory found for schedule ${scheduleId}. Cannot cancel inventory.`,
    );
    return;
  }
  await prisma.$transaction(async (tx) => {
    await tx.scheduleInventory.update({
      where: { scheduleId },
      data: {
        status: "CANCELLED",
        availableSeats: 0,
        locked: 0,
        booked: 0,
        version: { increment: 1 },
      },
    });

    await tx.seatInventory.updateMany({
      where: { scheduleId },
      data: {
        status: "CANCELLED",
      },
    });

    await tx.idempotencyRecord.create({
      data: { eventKey },
    });
  });

  logger.info(`Inventory cancelled for schedule ${scheduleId}.`);
  await inventoryProducer
    .publishSeatAvailabiltyUpdated({
      scheduleId,
      trainId: train.id,
      availableSeats: 0,
      locked: 0,
      booked: 0,
    })
    .catch((error) => {
      logger.error(
        `Failed to publish seat availability update for cancelled schedule ${scheduleId}`,
        { error },
      );
    });
};

export const recomputeSeatSegmentStatuses = async (
  tx,
  scheduleId,
  affectedIds,
) => {
  const statusChanges = {
    nowAvailable: 0,
    nowOccupied: 0,
    lockedToBooked: 0,
    bookedToLocked: 0,
  };

  for (const seatId of affectedIds) {
    const locks = await tx.seatSegmentLock.findMany({
      where: { scheduleId, seatId, status: { in: ["LOCKED", "BOOKED"] } },
      select: { status: true },
    });

    let newStatus = "BOOKED";

    if (locks.length === 0) newStatus = "AVAILABLE";
    else if (locks.some((s) => s.status === "LOCKED")) newStatus = "LOCKED";

    const oldLock = await tx.$queryRaw`
    SELECT "status" from seat_inventories WHERE
    "scheduleId" = ${scheduleId}
    AND "seatId" = ${seatId}
    FOR UPDATE NOWAIT
    `;

    if (oldLock[0].status === "LOCKED" && newStatus === "BOOKED") {
      statusChanges.lockedToBooked++;
    } else if (oldLock[0].status !== "AVAILABLE" && newStatus === "AVAILABLE") {
      statusChanges.nowAvailable++;
    } else if (oldLock[0].status === "AVAILABLE" && newStatus !== "AVAILABLE") {
      statusChanges.nowOccupied++;
    } else if (oldLock[0].status === "BOOKED" && newStatus === "LOCKED") {
      statusChanges.bookedToLocked++;
    }

    await tx.$executeRaw`
    UPDATE seat_inventories
    SET status = ${newStatus}::"SeatStatus",
        "lockedBy"      = CASE WHEN ${newStatus} = 'AVAILABLE' THEN NULL ELSE "lockedBy" END,
        "lockedAt"      = CASE WHEN ${newStatus} = 'AVAILABLE' THEN NULL ELSE "lockedAt" END,
        "lockExpiresAt" = CASE WHEN ${newStatus} = 'AVAILABLE' THEN NULL ELSE "lockExpiresAt" END,
        "bookingId"     = CASE WHEN ${newStatus} = 'AVAILABLE' THEN NULL ELSE "bookingId" END,
        version = version + 1,
        "updatedAt" = NOW()
        WHERE "scheduleId" = ${scheduleId} AND "seatId" = ${seatId}

    `;
  }
  return statusChanges;
};

export const recountScheduleAggregates = async (tx, scheduleId) => {
  const counts = await tx.$queryRaw`
  SELECT
    COUNT(*) FILTER(WHERE status = 'AVAILABLE') :: int as available,
    COUNT(*) FILTER(WHERE status = 'LOCKED') :: int as locked,
    COUNT(*) FILTER(WHERE status = 'BOOKED') :: int as booked
    FROM seat_inventories
    WHERE "scheduleId" = ${scheduleId}
  `;

  const { available, locked, booked } = counts[0];

  await tx.$executeRaw`
  UPDATE schedule_inventories 
  SET "available" = ${available} ,"locked" = ${locked}, "booked" = ${booked},
  version = version+1, "updatedAt" = NOW()
  WHERE "scheduleId" = ${scheduleId}

  `;
  return {
    available,
    locked,
    booked,
  };
};

const getAvailabilty = async (scheduleId) => {
  const schedule = await prisma.scheduleInventory.findUnique({
    where: { scheduleId },
  });

  if (!schedule) {
    throw new NotFoundError("Schedule not found");
  }
  return {
    scheduleId: schedule.scheduleId,
    trainId: schedule.trainId,
    trainNumber: schedule.trainNumber,
    trainName: schedule.trainName,
    departureDate: schedule.departureDate,
    totalSeats: schedule.totalSeats,
    available: schedule.available,
    locked: schedule.locked,
    booked: schedule.booked,
    status: schedule.status,
  };
};
const getSeatAvailability = async (scheduleId, filters) => {
  const schedule = await prisma.scheduleInventory.findUnique({
    where: { scheduleId },
  });
  let seats;

  if (!schedule) {
    throw new NotFoundError("Schedule not found");
  }
  const where = { scheduleId };
  if (filters.status) where.status = filters.status;
  if (filters.seatType) where.seatType = filters.seatType;

  seats = await prisma.seatInventory.findMany({
    where,
    orderBy: { seatNumber: "asc" },
    select: {
      seatId: true,
      seatNumber: true,
      seatType: true,
      price: true,
      status: true,
      lockedBy: true,
      lockExpiresAt: true,
      bookingId: true,
    },
  });
  if (filters.toSeq && filters.fromSeq) {
    const fromSeq = parseInt(filters.fromSeq);
    const toSeq = parseInt(filters.toSeq);
    const overlappingLocks = await prisma.seatSegmentLock.findMany({
      where: {
        scheduleId,
        status: { in: ["LOCKED", "BOOKED"] },
        fromSeq: { lt: toSeq },
        toSeq: { gt: fromSeq },
      },
      select: {
        seatId: true,
      },
    });
    const blockedSeats = new Set(overlappingLocks.map((s) => s.seatId));
    const seatsWithAnyLock = await prisma.seatSegmentLock.findMany({
      where: {
        scheduleId,
        status: { in: ["LOCKED", "BOOKED"] },
      },
      select: {
        seatId: true,
      },
      distinct: ["seatId"],
    });

    const seatWithLocks = new Set(seatsWithAnyLock.map((s) => s.seatId));
    seats = seats.map((seat) => {
      if (blockedSeats.has(seat.seatId)) {
        return { ...seat, segmentStatus: "UNAVAILABLE" };
      }
      if (
        (seat.status === "BOOKED" || seat.status === "LOCKED") &&
        !seatWithLocks.has(seat.seatId)
      ) {
        return { ...seat, segmentStatus: "UNAVAILABLE" };
      }
      return { ...seat, segmentStatus: "AVAILABLE" };
    });
  }

  const results = {
    scheduleId,
    totalSeats: schedule.totalSeats,
    seats,
  };

  return results;
};

const lockSeats = async ({
  scheduleId,
  seatIds,
  userId,
  ttlSeconds,
  fromSeq,
  toSeq,
}) => {
  const ttl = Math.min(
    Math.max(ttlSeconds || config.LOCK_TTL_SECONDS, 60),
    600,
  );
  const lockExpired = new Date(Date.now() + ttl * 1000);

  //TODO retryTransaction

  const results = await retryTransaction(async () => {
    return await prisma.$transaction(async (tx) => {
      const schedule = await tx.scheduleInventory.findUnique({
        where: { scheduleId },
      });

      if (!schedule) {
        throw new NotFoundError("Schedule not found in inventory");
      }

      if (schedule.status !== "ACTIVE") {
        throw new BadRequestError("Schedule is not active");
      }
      const seats = await tx.$queryRaw`
     SELECT id,"seatId","seatNumber",status,"lockedBy"
     FROM seat_inventories 
     WHERE "scheduleId" = ${scheduleId}
     AND "seatId" = ANY(${seatIds}::text[]) 
     FOR UPDATE NOWAIT
     `;

      if (seatIds.length !== seats.length) {
        throw new NotFoundError("Seats not found");
      }
      if (fromSeq && toSeq) {
        const overLapping = await tx.$queryRaw`
         SELECT "seatId" FROM seat_segment_locks
         WHERE "scheduleId" = ${scheduleId}
         AND "seatId" = ANY(${seatIds}::text[])
         AND status IN ('LOCKED','BOOKED')
         AND "fromSeq" < ${toSeq} 
         AND "toSeq" > ${fromSeq}
         FOR UPDATE NOWAIT
        `;
        if (overLapping.length) {
          throw new ConflictError("Seats are already booked/locked");
        }
        for (const seat of seats) {
          await tx.seatSegmentLock.create({
            data: {
              scheduleId,
              seatId: seat.seatId,
              fromSeq,
              toSeq,
              status: "LOCKED",
              lockedBy: userId,
              lockedAt: new Date(),
              lockExpiresAt: lockExpired,
            },
          });
        }
      } else {
        for (const seat of seats) {
          if (seat.status !== "AVAILABLE") {
            throw new ConflictError("Seat are not available");
          }
        }
      }
      if (fromSeq && toSeq) {
        const seadPkIds = seats.map((s) => s.id);
        await tx.$executeRaw`
        UPDATE seat_inventories
        SET "lockedBy"      = COALESCE("lockedBy", ${userId}),
            "lockedAt"      = COALESCE("lockedAt", NOW()),
            "lockExpiresAt" = ${lockExpired},
            "updatedAt"     = NOW()
        WHERE id = ANY(${seadPkIds}::text[])
      `;
        const affectedSeats = seats.map((s) => s.seatId);
        await recomputeSeatSegmentStatuses(tx, scheduleId, affectedSeats);
        const counts = await recountScheduleAggregates(tx, scheduleId);
        return {
          scheduleId,
          trainId: schedule.trainId,
          counts,
          lockedSeats: seats.map((s) => ({
            seatId: s.seatId,
            seatNumber: s.seatNumber,
            lockExpiresAt: lockExpired,
          })),
        };
      }

      const seatPkIds = seats.map((s) => s.id);
      await tx.$executeRaw`
      UPDATE seat_inventories
      SET status          = 'LOCKED',
          "lockedBy"      = ${userId},
          "lockedAt"      = NOW(),
          "lockExpiresAt" = ${lockExpired},
          "updatedAt"     = NOW(),
          version         = version + 1
      WHERE id = ANY(${seatPkIds}::text[])
      `;

      await tx.$executeRaw`
      UPDATE schedule_inventories
      SET available = available - ${seatPkIds.length},
          locked = locked + ${seatPkIds.length},
          version = version +1,
          "updatedAt" = NOW()
      WHERE "scheduleId" =${scheduleId}
      `;

      return {
        scheduleId,
        trainId: schedule.trainId,
        counts: {
          available: schedule.available - seatPkIds.length,
          locked: schedule.locked + seatPkIds.length,
          booked: schedule.booked,
        },
        lockedSeats: seats.map((s) => ({
          seatId: s.seatId,
          seatNumber: s.seatNumber,
          lockExpiresAt: lockExpired,
        })),
      };
    });
  });
  await enqueueSeatAvailabilty({ scheduleId, data: results });
  return results;
};

const unlockSeats = async ({ scheduleId, seatIds, userId, fromSeq, toSeq }) => {
  const results = await retryTransaction(async () => {
    return await prisma.$transaction(async (tx) => {
      const schedule = await tx.scheduleInventory.findUnique({
        where: { scheduleId },
      });

      if (!schedule) {
        throw new NotFoundError("Schedule not found in inventory");
      }

      if (schedule.status !== "ACTIVE") {
        throw new BadRequestError("Schedule is not active");
      }
      const seats = await tx.$queryRaw`
     SELECT id,"seatId","seatNumber",status,"lockedBy"
     FROM seat_inventories 
     WHERE "scheduleId" = ${scheduleId}
     AND "seatId" = ANY(${seatIds}::text[])  
     FOR UPDATE NOWAIT
     `;

      if (seatIds.length !== seats.length) {
        throw new NotFoundError("Seats not found");
      }

      if (fromSeq && toSeq) {
        // const overLapping = await tx.$queryRaw`
        //  SELECT seatId from seat_segment_locks
        //  WHERE "scheduleId" = ${scheduleId}
        //  AND "seatId" = ANY(${seatIds}::text[])
        //  AND status = "LOCKED"
        //  AND 'lockedBy' = ${userId},
        //  AND "fromSeq" < ${toSeq}
        //  AND "toSeq" > ${fromSeq}
        //  FOR UPDATE NOWAIT
        // `;

        // if (overLapping.length !== seats.length) {
        //   throw new ConflictError("Some/All seats are not belongs to you");
        // }
        const seatPkIds = seats.map((s) => s.seatId);
        await tx.seatSegmentLock.deleteMany({
          where: {
            lockedBy: userId,
            status: "LOCKED",
            fromSeq,
            toSeq,
            scheduleId,
            seatId: { in: seatPkIds },
          },
        });
        await recomputeSeatSegmentStatuses(tx, scheduleId, seatPkIds);
        const counts = await recountScheduleAggregates(tx, scheduleId);
        return {
          scheduleId,
          trainId: schedule.trainId,
          counts,
          unlockedSeats: seats.map((s) => ({
            seatId: s.seatId,
            seatNumber: s.seatNumber,
          })),
        };
      }
      const isNonLockedSeats = seats.some((s) => s.status !== "LOCKED");
      if (isNonLockedSeats) {
        throw new ConflictError("Some seats are not locked");
      }
      const notOwnedByUser = seats.filter((s) => s.lockedBy !== userId);
      if (notOwnedByUser.length > 0) {
        throw new ForbiddenError("Some seats are not locked by you");
      }
      const seatPkIds = seats.map((s) => s.id);
      await tx.$executeRaw`
      UPDATE seat_inventories
      SET status          = 'AVAILABLE',
          "lockedBy"      = NULL,
          "lockedAt"      = NULL,
          "lockExpiresAt" = NULL,
          "updatedAt"     = NOW(),
          version         = version + 1
      WHERE id = ANY(${seatPkIds}::text[])
      `;

      await tx.$executeRaw`
      UPDATE schedule_inventories
      SET available = available + ${seatPkIds.length},
          locked = locked - ${seatPkIds.length},
          version = version +1,
          "updatedAt" = NOW()
      WHERE "scheduleId" =${scheduleId}
      `;

      return {
        scheduleId,
        trainId: schedule.trainId,
        counts: {
          available: schedule.available + seatPkIds.length,
          locked: schedule.locked - seatPkIds.length,
          booked: schedule.booked,
        },
        unlockedSeats: seats.map((s) => ({
          seatId: s.seatId,
          seatNumber: s.seatNumber,
        })),
      };
    });
  });
  await enqueueSeatAvailabilty({ scheduleId, data: results });
  return results;
};

const confirmSeats = async ({
  seatIds,
  userId,
  scheduleId,
  bookingId,
  fromSeq,
  toSeq,
}) => {
  const results = await retryTransaction(async () => {
    return await prisma.$transaction(async (tx) => {
      const schedule = await tx.scheduleInventory.findUnique({
        where: { scheduleId },
      });

      if (!schedule) {
        throw new NotFoundError("Schedule not found in inventory");
      }

      if (schedule.status !== "ACTIVE") {
        throw new BadRequestError("Schedule is not active");
      }
      const seats = await tx.$queryRaw`
        SELECT id,"seatNumber",status,"lockedBy","seatId"
        FROM seat_inventories
        WHERE "scheduleId" = ${scheduleId} 
        AND "seatId" = ANY(${seatIds}::text[])  
        FOR UPDATE NOWAIT
      `;
      if (seatIds.length !== seats.length) {
        throw new NotFoundError("Not found some seats");
      }
      if (fromSeq && toSeq) {
        const update = await tx.$executeRaw`
        UPDATE seat_segment_locks
        SET status          = 'BOOKED',
            "bookingId"     = ${bookingId},
            "lockExpiresAt" = NULL,
            "updatedAt"     = NOW(),
            version         = version + 1
        WHERE "scheduleId" = ${scheduleId}
          AND "seatId" = ANY(${seatIds}::text[])
          AND "lockedBy" = ${userId}
          AND "fromSeq" = ${fromSeq}
          AND "toSeq" = ${toSeq}
          AND status = 'LOCKED'
        `;
        if (update === 0) {
          throw new ConflictError(
            "Seats segment lock expired or not found.Please try again",
          );
        }
      } else {
        const notLockedSeat = seats.filter((s) => s.status !== "LOCKED");
        if (notLockedSeat.length > 0) {
          throw new ConflictError("Some seats are not locked");
        }
        const notOwnedByUser = seats.filter((s) => s.lockedBy !== userId);
        if (notOwnedByUser.length > 0) {
          throw new ForbiddenError("Some seats are not locked by you");
        }
      }

      if (fromSeq && toSeq) {
        const affectedSeats = seats.map((s) => s.seatId);
        await recomputeSeatSegmentStatuses(tx, scheduleId, affectedSeats);
        const counts = await recountScheduleAggregates(tx, scheduleId);
        return {
          scheduleId,
          trainId: schedule.trainId,
          counts,
          bookingId,
          confirmedSeats: seats.map((s) => ({
            seatId: s.seatId,
            seatNumber: s.seatNumber,
            status: "BOOKED",
          })),
        };
      }
      const seatPkIds = seats.map((s) => s.id);
      await tx.$executeRaw`
      UPDATE seat_inventories
      SET status          = 'BOOKED',
          "bookingId"     = ${bookingId},
          "lockExpiresAt" = NULL,
          "updatedAt"     = NOW(),
          version         = version + 1
      WHERE id = ANY(${seatPkIds}::text[])
      `;
      await tx.$executeRaw`
      UPDATE schedule_inventories
      SET 
          locked = locked - ${seats.length},
          booked = booked + ${seats.length},
          version = version +1,
          "updatedAt" = NOW()
      WHERE "scheduleId" =${scheduleId}
      `;
      return {
        scheduleId,
        bookingId,
        trainId: schedule.trainId,
        counts: {
          available: schedule.available,
          locked: schedule.locked - seats.length,
          booked: schedule.booked + seats.length,
        },
        confirmedSeats: seats.map((s) => ({
          seatId: s.seatId,
          seatNumber: s.seatNumber,
          status: "BOOKED",
        })),
      };
    });
  });

  await enqueueSeatAvailabilty({ scheduleId, data: results });
  return results;
};

const cancelBooking = async ({ scheduleId, bookingId, userId }) => {
  const results = await retryTransaction(async () => {
    return await prisma.$transaction(async (tx) => {
      const schedule = await tx.scheduleInventory.findUnique({
        where: { scheduleId },
      });

      if (!schedule) {
        throw new NotFoundError("Schedule not found in inventory");
      }

      if (schedule.status !== "ACTIVE") {
        throw new BadRequestError("Schedule is not active");
      }
      const segmentLocks = await tx.seatSegmentLock.findMany({
        where: {
          scheduleId,
          bookingId: bookingId,
          status: "BOOKED",
        },
      });
      if (segmentLocks.length) {
        await tx.seatSegmentLock.deleteMany({
          where: {
            scheduleId,
            bookingId: bookingId,
            status: "BOOKED",
          },
        });

        const affectedSeats = [...new Set(segmentLocks.map((s) => s.seatId))];
        await recomputeSeatSegmentStatuses(tx, scheduleId, affectedSeats);
        const counts = await recountScheduleAggregates(tx, scheduleId);
        return {
          scheduleId,
          bookingId,
          trainId: schedule.trainId,
          counts,
          releasedSeats: affectedSeats,
        };
      }

      const seats = await tx.$queryRaw`
      SELECT id,"seatId","seatNumber",status,"lockedBy"
      FROM seat_inventories
      WHERE "scheduleId" = ${scheduleId} 
      AND "bookingId" = ${bookingId}  
      AND status = 'BOOKED'
      FOR UPDATE NOWAIT
    `;
      if (seats.length === 0) {
        throw new NotFoundError("No booked seats found for this booking");
      }

      const seatPkIds = seats.map((s) => s.id);
      await tx.$executeRaw`
      UPDATE seat_inventories
      SET status          = 'AVAILABLE',
          "bookingId"     = NULL,
          "lockedBy"      = NULL,
          "lockedAt"      = NULL,
          "lockExpiresAt" = NULL,
          "updatedAt"     = NOW(),
          version         = version + 1
      WHERE id = ANY(${seatPkIds}::text[])
      `;
      await tx.$executeRaw`
      UPDATE schedule_inventories
      SET 
          available = available + ${seats.length},
          booked = booked - ${seats.length},
          version = version +1,
          "updatedAt" = NOW()
      WHERE "scheduleId" =${scheduleId}
      `;

      return {
        scheduleId,
        bookingId,
        trainId: schedule.trainId,
        counts: {
          available: schedule.available + seats.length,
          locked: schedule.locked,
          booked: schedule.booked - seats.length,
        },
        releasedSeats: seats.map((s) => ({
          seatId: s.seatId,
          seatNumber: s.seatNumber,
        })),
      };
    });
  });
  await enqueueSeatAvailabilty({ scheduleId, data: results });
  return results;
};
export const inventoryService = {
  initializeInventory,
  canIScheduleInventory,
  getAvailabilty,
  getSeatAvailability,
  lockSeats,
  unlockSeats,
  confirmSeats,
  recomputeSeatSegmentStatuses,
  recountScheduleAggregates,
  cancelBooking,
};
