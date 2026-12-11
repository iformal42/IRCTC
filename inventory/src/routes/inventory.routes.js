import { Router } from "express";
import inventoryController from "../controllers/inventory.controller.js";
import { internalAuth } from "../middlewares/internalAuth.middleware.js";

const router = Router();

router.get(
  "/schedules/:scheduleId/availability",
  inventoryController.getScheduleAvailability,
);
router.get(
  "/schedules/:scheduleId/seats",
  inventoryController.getScheduleSeats,
);

// Internal: called by booking-service (protected by service key)
router.post("/seats/lock", internalAuth, inventoryController.lockSeats);
router.post("/seats/unlock", internalAuth, inventoryController.unlockSeats  );
export default router;
