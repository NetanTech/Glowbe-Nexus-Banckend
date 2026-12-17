import crypto from "crypto";
import express, { Response } from "express";
import { query, queryOne } from "../config/database";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { authStrictLimiter } from "../middleware/rateLimit";
import { notifyUser, safeNotify } from "../services/notificationService";
import { ensureUserWallets, lockWallet, serializeWallet } from "../services/walletService";

const router = express.Router();

type InvestmentRow = {
  investment_id: string;
  user_id: string;
  reference: string;
  portfolio_id: string;
  portfolio_name: string;
  currency: "NGN" | "USD";
  principal: string;
  rate: string;
  tenure_years: number;
  projected_maturity: string;
  status: string;
  starts_at: string;
  matures_at: string;
  created_at: string;
  updated_at: string;
};

const PORTFOLIOS: Record<
  string,
  { name: string; rate: number; min: { NGN: number; USD: number } }
> = {
  conservative: { name: "Conservative Growth", rate: 19, min: { USD: 500, NGN: 500_000 } },
  balanced: { name: "Balanced Growth", rate: 22, min: { USD: 500, NGN: 500_000 } },
  aggressive: { name: "Aggressive Growth", rate: 36, min: { USD: 500, NGN: 500_000 } },
};

function makeReference() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `INV-${stamp}${rand}`;
}

function addYearsIso(years: number) {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function projectedValue(principal: number, ratePct: number, years: number) {
  return Number((principal * Math.pow(1 + ratePct / 100, years)).toFixed(2));
}

function serializeInvestment(row: InvestmentRow) {
  const principal = Number(row.principal);
  const rate = Number(row.rate);
  const projected = Number(row.projected_maturity);
  const starts = new Date(row.starts_at);
  const matures = new Date(row.matures_at);
  const now = new Date();
  const totalMs = Math.max(matures.getTime() - starts.getTime(), 1);
  const doneMs = Math.min(Math.max(now.getTime() - starts.getTime(), 0), totalMs);
  const progress = Math.round((doneMs / totalMs) * 100);
  const daysLeft = Math.max(0, Math.ceil((matures.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));

  return {
    id: row.reference,
    investmentId: row.investment_id,
    reference: row.reference,
    portfolioId: row.portfolio_id,
    name: row.portfolio_name,
    currency: row.currency,
    principal,
    current: principal,
    growth: 0,
    rate,
    tenureYears: row.tenure_years,
    term: `${row.tenure_years} yr${row.tenure_years === 1 ? "" : "s"}`,
    projectedMaturity: projected,
    status: row.status === "active" ? "Active" : row.status === "notice" ? "Notice given" : row.status === "matured" ? "Matured" : "Cancelled",
    startsAt: row.starts_at,
    maturesAt: row.matures_at,
    progress,
    daysLeft,
    createdAt: row.created_at,
  };
}

router.get("/", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const rows = await query<InvestmentRow>(
      `select investment_id, user_id, reference, portfolio_id, portfolio_name, currency,
              principal, rate, tenure_years, projected_maturity, status, starts_at, matures_at,
              created_at, updated_at
       from investments
       where user_id = $1
       order by created_at desc`,
      [req.user!.id]
    );
    res.json({ success: true, data: { investments: rows.map(serializeInvestment) } });
  } catch (error) {
    console.error("List investments error:", error);
    res.status(500).json({ success: false, message: "Could not load investments" });
  }
});

router.get("/:reference", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const row = await queryOne<InvestmentRow>(
      `select investment_id, user_id, reference, portfolio_id, portfolio_name, currency,
              principal, rate, tenure_years, projected_maturity, status, starts_at, matures_at,
              created_at, updated_at
       from investments
       where reference = $1 and user_id = $2`,
      [String(req.params.reference || ""), req.user!.id]
    );
    if (!row) {
      res.status(404).json({ success: false, message: "Investment not found" });
      return;
    }
    res.json({ success: true, data: { investment: serializeInvestment(row) } });
  } catch (error) {
    console.error("Get investment error:", error);
    res.status(500).json({ success: false, message: "Could not load investment" });
  }
});

router.post("/", authenticateToken, authStrictLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const portfolioId = String(req.body?.portfolioId || "").trim().toLowerCase();
    const currency = String(req.body?.currency || "USD").toUpperCase() as "NGN" | "USD";
    const principal = Number(req.body?.principal ?? req.body?.amount);
    const tenureYears = Number(req.body?.tenureYears ?? req.body?.tenure);

    const portfolio = PORTFOLIOS[portfolioId];
    if (!portfolio) {
      res.status(400).json({ success: false, message: "Choose a valid portfolio." });
      return;
    }
    if (currency !== "NGN" && currency !== "USD") {
      res.status(400).json({ success: false, message: "Currency must be NGN or USD." });
      return;
    }
    if (!Number.isInteger(tenureYears) || tenureYears < 1 || tenureYears > 5) {
      res.status(400).json({ success: false, message: "Tenure must be 1 to 5 years." });
      return;
    }
    if (!Number.isFinite(principal) || principal < portfolio.min[currency]) {
      res.status(400).json({
        success: false,
        message:
          currency === "NGN"
            ? `Minimum NGN investment is ₦${portfolio.min.NGN.toLocaleString()}`
            : `Minimum USD investment is $${portfolio.min.USD.toLocaleString()}`,
      });
      return;
    }

    const identity = await queryOne<{ identity_submitted_at: string | null }>(
      `select identity_submitted_at from users where user_id = $1`,
      [req.user!.id]
    );
    if (!identity?.identity_submitted_at) {
      res.status(400).json({
        success: false,
        field: "identity",
        message: "Verify your identity (BVN) before investing.",
      });
      return;
    }

    await ensureUserWallets(req.user!.id);

    const reference = typeof req.body?.reference === "string" && req.body.reference.startsWith("INV-")
      ? req.body.reference
      : makeReference();
    const projected = projectedValue(principal, portfolio.rate, tenureYears);
    const startsAt = todayIso();
    const maturesAt = addYearsIso(tenureYears);

    try {
      await lockWallet({
        userId: req.user!.id,
        currency,
        amount: principal,
        reference,
        provider: "investment",
        description: `Investment · ${portfolio.name}`,
        metadata: { portfolioId, tenureYears },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not lock funds";
      res.status(message.includes("Insufficient") ? 400 : 500).json({ success: false, message });
      return;
    }

    const row = await queryOne<InvestmentRow>(
      `insert into investments (
         user_id, reference, portfolio_id, portfolio_name, currency, principal, rate,
         tenure_years, projected_maturity, status, starts_at, matures_at, metadata
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10,$11,$12::jsonb)
       on conflict (reference) do update set updated_at = now()
       returning investment_id, user_id, reference, portfolio_id, portfolio_name, currency,
                 principal, rate, tenure_years, projected_maturity, status, starts_at, matures_at,
                 created_at, updated_at`,
      [
        req.user!.id,
        reference,
        portfolioId,
        portfolio.name,
        currency,
        principal,
        portfolio.rate,
        tenureYears,
        projected,
        startsAt,
        maturesAt,
        JSON.stringify({ source: "wallet" }),
      ]
    );

    const wallets = await ensureUserWallets(req.user!.id);
    safeNotify(
      notifyUser({
        userId: req.user!.id,
        kind: "investment",
        category: "Investments",
        icon: "chart",
        title: "Investment created",
        body: `${portfolio.name} (${reference}) is active.`,
        href: "/investments",
      })
    );
    res.status(201).json({
      success: true,
      message: "Investment created",
      data: {
        investment: serializeInvestment(row!),
        wallets: wallets.map(serializeWallet),
      },
    });
  } catch (error) {
    console.error("Create investment error:", error);
    res.status(500).json({ success: false, message: "Could not create investment" });
  }
});

export default router;
