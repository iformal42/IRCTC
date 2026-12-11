import catchAsync from "../../../shared/constans/catchAsync.js";
import { inventoryService } from "../services/inventory.services.js";
import { BadRequestError } from "../utils/error.js";

const getScheduleAvailability = catchAsync(async (req, res) => {
  const { scheduleId } = req.params;
  if (!scheduleId || !scheduleId?.trim()) {
    throw new BadRequestError("Invalid schedule Id ");
  }

  const data = await inventoryService.getAvailabilty(scheduleId);

  res.status(200).json({
    success: true,
    data,
  });
});
const getScheduleSeats = catchAsync(async (req, res, next) => {
  const { scheduleId } = req.params;
  if (!scheduleId || !scheduleId?.trim()) {
    throw new BadRequestError("Invalid schedule Id ");
  }
  const { status, seatType, fromSeq, toSeq } = req.query;
  const filters = {};
  if (status) filters.status = status;
  if (seatType) filters.seatType = seatType;
  if (fromSeq) filters.fromSeq = fromSeq;
  if (toSeq) filters.toSeq = toSeq;
  const data = await inventoryService.getSeatAvailability(scheduleId, filters);
  res.status(200).json({
    success: true,
    data,
  });
});

const lockSeats = catchAsync(async (req, res) => {
  const { scheduleId, fromSeq, toSeq, seatIds, ttlSeconds, userId } = req.body;

  if (!scheduleId || !userId) {
    throw new BadRequestError("ScheduleId and Used Id is missing ");
  }
  if (!seatIds || !Array.isArray(seatIds)) {
    throw new BadRequestError("Seat ids are invalid");
  }

  const results = await inventoryService.lockSeats({
    scheduleId,
    seatIds,
    userId,
    ttlSeconds,
    fromSeq,
    toSeq,
  });

  return res.status(201).json({
    success: true,
    message: "Seats are locked",
    data: results,
  });
});
const unlockSeats = catchAsync(async (req, res) => {
  const { scheduleId, fromSeq, toSeq, seatIds, userId } = req.body;

  if (!scheduleId || !userId) {
    throw new BadRequestError("ScheduleId and Used Id is missing ");
  }
  if (!seatIds || !Array.isArray(seatIds)) {
    throw new BadRequestError("Seat ids are invalid");
  }

  const results = await inventoryService.unlockSeats({
    scheduleId,
    seatIds,
    userId,
    fromSeq,
    toSeq,
  });

  return res.status(201).json({
    success: true,
    message: "Seats are released",
    data: results,
  });
});

const inventoryController = {
  getScheduleAvailability,
  getScheduleSeats,
  lockSeats,
  unlockSeats,
};
export default inventoryController;
