import express, { Response } from "express";
import { usdNgnRate } from "../services/academyAccessService";

const router = express.Router();

router.get("/", (_req, res: Response) => {
  const usdNgn = usdNgnRate();
  res.json({
    success: true,
    data: {
      base: "USD",
      quote: "NGN",
      usdNgn,
      updatedAt: new Date().toISOString(),
    },
  });
});

export default router;
