import config from "../config/index.js";
import { ForbiddenError } from "../utils/error.js";

export const internalAuth = (req, res, next) => {
  const serviceKey = req.headers["x-internal-service-key"];
  if (
    !config.INTERNAL_SERVICE_KEY ||
    !serviceKey ||
    serviceKey !== config.INTERNAL_SERVICE_KEY
  ) {
    throw new ForbiddenError("Invalid or missging service key");
  }
  next();
};
