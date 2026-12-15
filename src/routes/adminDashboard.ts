import express, { Response } from "express";
import { queryOne } from "../config/database";
import { authenticateToken, AuthRequest, requireAdmin } from "../middleware/auth";
import { listExpiredPendingRemoval, listPendingAccess } from "../services/academyAccessService";
import { usdNgnRate } from "../services/academyAccessService";

const router = express.Router();

router.use(authenticateToken, requireAdmin);

router.get("/overview", async (_req: AuthRequest, res: Response) => {
  try {
    const counts = await queryOne<{
      users: string;
      active_users: string;
      frozen_users: string;
      active_investments: string;
      investment_principal_usd: string;
      course_purchases: string;
      pending_identity: string;
    }>(
      `select
         (select count(*)::text from users where role = 'user') as users,
         (select count(*)::text from users where role = 'user' and account_status = 'active') as active_users,
         (select count(*)::text from users where role = 'user' and account_status in ('suspended','banned')) as frozen_users,
         (select count(*)::text from investments where status = 'active') as active_investments,
         (select coalesce(sum(principal),0)::text from investments where status = 'active' and currency = 'USD') as investment_principal_usd,
         (select count(*)::text from purchases where category = 'Courses') as course_purchases,
         (select count(*)::text from users where role = 'user' and identity_submitted_at is null and account_status = 'active') as pending_identity`
    );

    const pendingAccess = await listPendingAccess();
    const expiredAccess = await listExpiredPendingRemoval();

    res.json({
      success: true,
      data: {
        usdNgnRate: usdNgnRate(),
        kpis: {
          users: Number(counts?.users || 0),
          activeUsers: Number(counts?.active_users || 0),
          frozenUsers: Number(counts?.frozen_users || 0),
          activeInvestments: Number(counts?.active_investments || 0),
          investmentPrincipalUsd: Number(counts?.investment_principal_usd || 0),
          coursePurchases: Number(counts?.course_purchases || 0),
        },
        attention: [
          {
            id: "academy-pending",
            label: "Academy access to grant",
            detail: "Buyers waiting for YouTube private access",
            count: pendingAccess.length,
            href: "/academy?tab=access",
            tone: pendingAccess.length ? "warning" : "neutral",
            icon: "timer",
          },
          {
            id: "academy-expired",
            label: "Academy access to remove",
            detail: "Expired purchases still on YouTube",
            count: expiredAccess.length,
            href: "/academy?tab=access",
            tone: expiredAccess.length ? "danger" : "neutral",
            icon: "shield",
          },
          {
            id: "frozen-users",
            label: "Frozen accounts",
            detail: "Suspended or banned users",
            count: Number(counts?.frozen_users || 0),
            href: "/users",
            tone: Number(counts?.frozen_users || 0) ? "warning" : "neutral",
            icon: "shield",
          },
          {
            id: "identity-pending",
            label: "No identity on file",
            detail: "Active users without BVN identity",
            count: Number(counts?.pending_identity || 0),
            href: "/users?tab=kyc",
            tone: "neutral",
            icon: "messages",
          },
        ],
      },
    });
  } catch (error) {
    console.error("Admin dashboard overview error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
