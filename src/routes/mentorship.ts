import express, { Request, Response } from "express";
import crypto from "crypto";
import { query, queryOne } from "../config/database";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { authStrictLimiter } from "../middleware/rateLimit";
import { usdNgnRate } from "../services/academyAccessService";
import {
  debitPurchase,
  ensureUserWallets,
  purchaseCoverage,
  serializeWallet,
} from "../services/walletService";

const router = express.Router();
const PERIOD_DAYS = 30;

type TierRow = {
  tier_id: string;
  name: string;
  billing: "monthly" | "application";
  price: string | null;
  currency: "NGN" | "USD";
  consultation_fee: string | null;
  access_url: string;
  calendly_url: string;
  link_label: string;
  link_host: string;
  benefits: unknown;
  published: boolean;
  sort_order: number;
};

type SubscriptionRow = {
  subscription_id: string;
  user_id: string;
  tier_id: string;
  purchase_id: string | null;
  status: "active" | "failed" | "cancelled";
  amount: string;
  currency: "NGN" | "USD";
  reference: string;
  current_period_start: string;
  current_period_end: string;
  cancel_at_period_end: boolean;
  next_charge_at: string | null;
  failed_at: string | null;
  member_since: string;
};

type PurchaseRow = {
  purchase_id: string;
  reference: string;
  title: string;
  badge: string | null;
  category: string;
  product_id: string;
  currency: "NGN" | "USD";
  amount: string;
  status: string;
  access_url: string;
  link_label: string;
  link_host: string;
  plan: string | null;
  paid_with: string | null;
  access_starts_at: string;
  access_ends_at: string | null;
  created_at: string;
};

function makeRef(prefix: string) {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
}

function addDays(days: number, from = new Date()) {
  return new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
}

function serializeTier(row: TierRow) {
  const benefits = Array.isArray(row.benefits) ? row.benefits : [];
  return {
    id: row.tier_id,
    name: row.name,
    billing: row.billing,
    price: row.price == null ? null : Number(row.price),
    currency: row.currency,
    consultationFee: row.consultation_fee == null ? null : Number(row.consultation_fee),
    linkLabel: row.link_label,
    linkHost: row.link_host,
    benefits: benefits.map(String),
    popular: row.tier_id === "private",
  };
}

function serializeSubscription(row: SubscriptionRow, tierName?: string) {
  return {
    id: row.reference,
    subscriptionId: row.subscription_id,
    tierId: row.tier_id,
    tierName: tierName || row.tier_id,
    status: row.status,
    amount: Number(row.amount),
    currency: row.currency,
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    cancelAtPeriodEnd: row.cancel_at_period_end,
    nextChargeAt: row.next_charge_at,
    failedAt: row.failed_at,
    memberSince: row.member_since,
  };
}

router.get("/tiers", async (_req: Request, res: Response) => {
  try {
    const rows = await query<TierRow>(
      `select * from mentorship_tiers where published = true order by sort_order asc`
    );
    res.json({ success: true, data: { tiers: rows.map(serializeTier) } });
  } catch (error) {
    console.error("List mentorship tiers error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/subscriptions/me", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    // Fail overdue active subscriptions (wallet renewals are manual in phase 1).
    await query(
      `update subscriptions
       set status = 'failed', failed_at = coalesce(failed_at, now()), updated_at = now()
       where user_id = $1
         and status = 'active'
         and cancel_at_period_end = false
         and current_period_end < now()`,
      [req.user!.id]
    );
    await query(
      `update purchases p
       set status = 'Payment failed', updated_at = now()
       from subscriptions s
       where p.purchase_id = s.purchase_id
         and s.user_id = $1
         and s.status = 'failed'
         and p.category = 'Mentorship'
         and p.status = 'Active'`,
      [req.user!.id]
    );

    const rows = await query<SubscriptionRow & { tier_name: string }>(
      `select s.*, t.name as tier_name
       from subscriptions s
       join mentorship_tiers t on t.tier_id = s.tier_id
       where s.user_id = $1
       order by s.created_at desc`,
      [req.user!.id]
    );

    res.json({
      success: true,
      data: {
        subscriptions: rows.map((r) => serializeSubscription(r, r.tier_name)),
      },
    });
  } catch (error) {
    console.error("List subscriptions error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post(
  "/tiers/:tierId/subscribe",
  authenticateToken,
  authStrictLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const tier = await queryOne<TierRow>(
        `select * from mentorship_tiers where tier_id = $1 and published = true`,
        [req.params.tierId]
      );
      if (!tier || tier.billing !== "monthly" || tier.price == null) {
        res.status(400).json({
          success: false,
          message: "This tier is not available for monthly subscription. Use the Private application flow.",
        });
        return;
      }

      await ensureUserWallets(req.user!.id);
      const price = Number(tier.price);
      const coverage = await purchaseCoverage(req.user!.id, tier.currency, price, usdNgnRate());
      if (!coverage.ok) {
        res.status(400).json({
          success: false,
          message: "Insufficient wallet balance. Fund your NGN or USD wallet to subscribe.",
          data: { required: price, available: coverage.available, currency: tier.currency },
        });
        return;
      }

      const existing = await queryOne<SubscriptionRow>(
        `select * from subscriptions where user_id = $1 and tier_id = $2`,
        [req.user!.id, tier.tier_id]
      );
      if (existing && existing.status === "active" && new Date(existing.current_period_end) > new Date()) {
        res.status(400).json({
          success: false,
          message: "You already have an active subscription for this tier.",
        });
        return;
      }

      const reference = makeRef("SUB");
      const periodEnd = addDays(PERIOD_DAYS);

      const paid = await debitPurchase({
        userId: req.user!.id,
        currency: tier.currency,
        amount: price,
        reference,
        rate: usdNgnRate(),
        provider: "wallet",
        description: `Mentorship: ${tier.name}`,
        metadata: { tier_id: tier.tier_id, category: "Mentorship" },
      });

      const purchase = await queryOne<PurchaseRow>(
        `insert into purchases (
           user_id, category, product_id, title, badge, currency, amount, status,
           reference, access_url, link_label, link_host, plan, paid_with,
           access_ends_at, metadata
         ) values (
           $1, 'Mentorship', $2, $3, 'Mentorship', $4, $5, 'Active',
           $6, $7, $8, $9, 'Monthly', $10,
           $11, $12::jsonb
         )
         returning *`,
        [
          req.user!.id,
          tier.tier_id,
          tier.name,
          tier.currency,
          price,
          reference,
          tier.access_url,
          tier.link_label,
          tier.link_host,
          paid.paidWith,
          periodEnd,
          JSON.stringify({ tier_id: tier.tier_id, billing: "monthly" }),
        ]
      );

      const priorMemberSince = existing?.member_since || null;
      const sub = await queryOne<SubscriptionRow>(
        `insert into subscriptions (
           user_id, tier_id, purchase_id, status, amount, currency, reference,
           current_period_start, current_period_end, next_charge_at, member_since, metadata
         ) values (
           $1, $2, $3, 'active', $4, $5, $6,
           now(), $7, $7, coalesce($9::timestamptz, now()),
           $8::jsonb
         )
         on conflict (user_id, tier_id) do update set
           purchase_id = excluded.purchase_id,
           status = 'active',
           amount = excluded.amount,
           currency = excluded.currency,
           reference = excluded.reference,
           current_period_start = now(),
           current_period_end = excluded.current_period_end,
           next_charge_at = excluded.next_charge_at,
           cancel_at_period_end = false,
           failed_at = null,
           updated_at = now()
         returning *`,
        [
          req.user!.id,
          tier.tier_id,
          purchase!.purchase_id,
          price,
          tier.currency,
          reference,
          periodEnd,
          JSON.stringify({ last_purchase_reference: reference }),
          priorMemberSince,
        ]
      );

      const wallets = await ensureUserWallets(req.user!.id);
      res.status(201).json({
        success: true,
        message: "Mentorship subscription started",
        data: {
          subscription: serializeSubscription(sub!, tier.name),
          purchase: {
            id: purchase!.reference,
            accessUrl: purchase!.access_url,
            linkLabel: purchase!.link_label,
            linkHost: purchase!.link_host,
          },
          wallets: wallets.map(serializeWallet),
        },
      });
    } catch (error) {
      console.error("Subscribe mentorship error:", error);
      const message = error instanceof Error ? error.message : "Could not subscribe";
      res.status(message.includes("Insufficient") ? 400 : 500).json({ success: false, message });
    }
  }
);

router.post(
  "/subscriptions/:tierId/renew",
  authenticateToken,
  authStrictLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const tier = await queryOne<TierRow>(
        `select * from mentorship_tiers where tier_id = $1 and published = true`,
        [req.params.tierId]
      );
      if (!tier || tier.billing !== "monthly" || tier.price == null) {
        res.status(400).json({ success: false, message: "Invalid mentorship tier" });
        return;
      }

      const sub = await queryOne<SubscriptionRow>(
        `select * from subscriptions where user_id = $1 and tier_id = $2`,
        [req.user!.id, tier.tier_id]
      );
      if (!sub) {
        res.status(404).json({ success: false, message: "No subscription found. Subscribe first." });
        return;
      }

      const price = Number(tier.price);
      await ensureUserWallets(req.user!.id);
      const coverage = await purchaseCoverage(req.user!.id, tier.currency, price, usdNgnRate());
      if (!coverage.ok) {
        res.status(400).json({
          success: false,
          message: "Insufficient wallet balance to renew.",
        });
        return;
      }

      const reference = makeRef("SUB");
      const base = new Date(sub.current_period_end) > new Date() ? new Date(sub.current_period_end) : new Date();
      const periodEnd = addDays(PERIOD_DAYS, base);

      const paid = await debitPurchase({
        userId: req.user!.id,
        currency: tier.currency,
        amount: price,
        reference,
        rate: usdNgnRate(),
        provider: "wallet",
        description: `Mentorship renewal: ${tier.name}`,
        metadata: { tier_id: tier.tier_id, renew: true },
      });

      const purchase = await queryOne<PurchaseRow>(
        `insert into purchases (
           user_id, category, product_id, title, badge, currency, amount, status,
           reference, access_url, link_label, link_host, plan, paid_with,
           access_ends_at, metadata
         ) values (
           $1, 'Mentorship', $2, $3, 'Mentorship', $4, $5, 'Active',
           $6, $7, $8, $9, 'Monthly', $10,
           $11, $12::jsonb
         )
         returning *`,
        [
          req.user!.id,
          tier.tier_id,
          tier.name,
          tier.currency,
          price,
          reference,
          tier.access_url,
          tier.link_label,
          tier.link_host,
          paid.paidWith,
          periodEnd,
          JSON.stringify({ tier_id: tier.tier_id, renew: true }),
        ]
      );

      const updated = await queryOne<SubscriptionRow>(
        `update subscriptions
         set purchase_id = $2,
             status = 'active',
             reference = $3,
             current_period_start = now(),
             current_period_end = $4,
             next_charge_at = $4,
             cancel_at_period_end = false,
             failed_at = null,
             updated_at = now()
         where subscription_id = $1
         returning *`,
        [sub.subscription_id, purchase!.purchase_id, reference, periodEnd]
      );

      // Mark older active mentorship purchases for this tier as superseded history (keep Active only on current)
      await query(
        `update purchases
         set status = case when access_ends_at > now() then 'Cancelled' else 'Expired' end,
             updated_at = now()
         where user_id = $1
           and category = 'Mentorship'
           and product_id = $2
           and purchase_id <> $3
           and status in ('Active', 'Payment failed')`,
        [req.user!.id, tier.tier_id, purchase!.purchase_id]
      );

      const wallets = await ensureUserWallets(req.user!.id);
      res.json({
        success: true,
        message: "Subscription renewed",
        data: {
          subscription: serializeSubscription(updated!, tier.name),
          wallets: wallets.map(serializeWallet),
        },
      });
    } catch (error) {
      console.error("Renew mentorship error:", error);
      const message = error instanceof Error ? error.message : "Could not renew";
      res.status(message.includes("Insufficient") ? 400 : 500).json({ success: false, message });
    }
  }
);

router.post(
  "/subscriptions/:tierId/cancel",
  authenticateToken,
  authStrictLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const sub = await queryOne<SubscriptionRow>(
        `select * from subscriptions where user_id = $1 and tier_id = $2`,
        [req.user!.id, req.params.tierId]
      );
      if (!sub) {
        res.status(404).json({ success: false, message: "No subscription found" });
        return;
      }

      const updated = await queryOne<SubscriptionRow>(
        `update subscriptions
         set status = 'cancelled',
             cancel_at_period_end = true,
             next_charge_at = null,
             updated_at = now()
         where subscription_id = $1
         returning *`,
        [sub.subscription_id]
      );

      // Keep purchase Active until current_period_end so the community link still shows as usable.
      const tier = await queryOne<TierRow>(`select * from mentorship_tiers where tier_id = $1`, [sub.tier_id]);
      res.json({
        success: true,
        message: "Subscription cancelled. Access remains until the current period ends.",
        data: { subscription: serializeSubscription(updated!, tier?.name) },
      });
    } catch (error) {
      console.error("Cancel mentorship error:", error);
      res.status(500).json({ success: false, message: "Something went wrong!" });
    }
  }
);

router.post(
  "/private/apply",
  authenticateToken,
  authStrictLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const tier = await queryOne<TierRow>(
        `select * from mentorship_tiers where tier_id = 'private' and published = true`
      );
      if (!tier || tier.consultation_fee == null) {
        res.status(503).json({ success: false, message: "Private mentorship is not available" });
        return;
      }

      const body = req.body || {};
      const fullName = String(body.fullName || body.name || "").trim();
      const email = String(body.email || req.user!.email || "").trim().toLowerCase();
      const phone = String(body.phone || "").trim();
      const professionalLevel = String(body.professionalLevel || "").trim();
      const experience = String(body.experience || "").trim();
      const capitalRange = String(body.capitalRange || "").trim();
      const goals = String(body.goals || "").trim();
      const availability = String(body.availability || "").trim();

      if (!fullName || !email || !phone || !professionalLevel || !experience || !capitalRange || !goals || !availability) {
        res.status(400).json({
          success: false,
          message: "Complete all application fields before paying the consultation fee.",
        });
        return;
      }

      const fee = Number(tier.consultation_fee);
      await ensureUserWallets(req.user!.id);
      const coverage = await purchaseCoverage(req.user!.id, tier.currency, fee, usdNgnRate());
      if (!coverage.ok) {
        res.status(400).json({
          success: false,
          message: "Insufficient wallet balance for the consultation fee.",
          data: { required: fee, available: coverage.available, currency: tier.currency },
        });
        return;
      }

      const reference = makeRef("APP");
      const paid = await debitPurchase({
        userId: req.user!.id,
        currency: tier.currency,
        amount: fee,
        reference,
        rate: usdNgnRate(),
        provider: "wallet",
        description: "Private mentorship consultation fee (non-refundable)",
        metadata: { tier_id: "private", consultation: true },
      });

      const purchase = await queryOne<PurchaseRow>(
        `insert into purchases (
           user_id, category, product_id, title, badge, currency, amount, status,
           reference, access_url, link_label, link_host, plan, paid_with, metadata
         ) values (
           $1, 'Mentorship', 'private', 'Private consultation', 'Private mentorship', $2, $3, 'Call booked',
           $4, $5, $6, $7, 'Consultation fee (non-refundable)', $8, $9::jsonb
         )
         returning *`,
        [
          req.user!.id,
          tier.currency,
          fee,
          reference,
          tier.calendly_url,
          tier.link_label || "Calendly booking",
          tier.link_host || "Calendly",
          paid.paidWith,
          JSON.stringify({ consultation: true, non_refundable: true }),
        ]
      );

      const application = await queryOne<{ application_id: string; status: string }>(
        `insert into mentorship_applications (
           user_id, full_name, email, phone, professional_level, experience, capital_range,
           goals, availability, consultation_fee, currency, status, payment_reference,
           purchase_id, calendly_url
         ) values (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12,$13,$14
         )
         returning application_id, status`,
        [
          req.user!.id,
          fullName,
          email,
          phone,
          professionalLevel,
          experience,
          capitalRange,
          goals,
          availability,
          fee,
          tier.currency,
          reference,
          purchase!.purchase_id,
          tier.calendly_url,
        ]
      );

      const wallets = await ensureUserWallets(req.user!.id);
      res.status(201).json({
        success: true,
        message: "Consultation fee paid. Book your call with the Calendly link.",
        data: {
          application: {
            id: application!.application_id,
            status: application!.status,
            reference,
            calendlyUrl: tier.calendly_url,
            fee,
            currency: tier.currency,
            nonRefundable: true,
          },
          purchase: {
            id: purchase!.reference,
            accessUrl: purchase!.access_url,
            linkLabel: purchase!.link_label,
            status: purchase!.status,
          },
          wallets: wallets.map(serializeWallet),
        },
      });
    } catch (error) {
      console.error("Private apply error:", error);
      const message = error instanceof Error ? error.message : "Could not submit application";
      res.status(message.includes("Insufficient") ? 400 : 500).json({ success: false, message });
    }
  }
);

export default router;
