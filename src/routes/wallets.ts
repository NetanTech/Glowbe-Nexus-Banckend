import express, { Response } from "express";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { usdNgnRate } from "../services/academyAccessService";
import {
  ensureUserWallets,
  listLedger,
  serializeWallet,
} from "../services/walletService";

const router = express.Router();

router.use(authenticateToken);

router.get("/", async (req: AuthRequest, res: Response) => {
  try {
    const wallets = await ensureUserWallets(req.user!.id);
    res.json({
      success: true,
      data: {
        wallets: wallets.map(serializeWallet),
        usdNgnRate: usdNgnRate(),
      },
    });
  } catch (error) {
    console.error("List wallets error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/ledger", async (req: AuthRequest, res: Response) => {
  try {
    await ensureUserWallets(req.user!.id);
    const limit = Number(req.query.limit || 50);
    const entries = await listLedger(req.user!.id, limit);
    res.json({
      success: true,
      data: {
        entries: entries.map((e) => ({
          id: e.entry_id,
          currency: e.currency,
          type: e.entry_type,
          amount: Number(e.amount),
          availableAfter: Number(e.balance_available_after),
          lockedAfter: Number(e.balance_locked_after),
          pendingAfter: Number(e.balance_pending_after),
          reference: e.reference,
          provider: e.provider,
          description: e.description,
          createdAt: e.created_at,
        })),
      },
    });
  } catch (error) {
    console.error("List ledger error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
