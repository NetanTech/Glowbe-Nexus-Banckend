import express, { Response } from "express";
import crypto from "crypto";
import { query, queryOne } from "../config/database";
import { authenticateToken, AuthRequest, requireAdmin } from "../middleware/auth";
import {
  creditWallet,
  debitWallet,
  ensureUserWallets,
  getUserWallets,
  serializeWallet,
} from "../services/walletService";
import { notifyUser, safeNotify } from "../services/notificationService";

const router = express.Router();

router.use(authenticateToken, requireAdmin);

type UserListRow = {
  user_id: string;
  name: string;
  email: string;
  phone_number: string | null;
  role: string;
  email_verified: boolean;
  account_status: string;
  profile_picture: string | null;
  identity_country: string | null;
  bvn_last4: string | null;
  identity_submitted_at: string | null;
  display_currency: "NGN" | "USD" | null;
  created_at: string;
  updated_at: string;
  wallet_usd_available: string | null;
  wallet_usd_locked: string | null;
  wallet_usd_pending: string | null;
  wallet_ngn_available: string | null;
  wallet_ngn_locked: string | null;
  wallet_ngn_pending: string | null;
  investments_count: string;
  purchases_count: string;
};

function money(n: number, currency: "USD" | "NGN") {
  return new Intl.NumberFormat(currency === "NGN" ? "en-NG" : "en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(n);
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "GN";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function avatarColor(seed: string) {
  const colors = ["#17253B", "#2A446B", "#0E8938", "#B54708", "#6941C6", "#C01048"];
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h + seed.charCodeAt(i) * 17) % colors.length;
  return colors[h];
}

function countryLabel(code: string | null) {
  if (!code) return "—";
  const map: Record<string, string> = {
    NG: "Nigeria",
    GH: "Ghana",
    GB: "United Kingdom",
    UK: "United Kingdom",
    US: "United States",
    PT: "Portugal",
  };
  return map[code.toUpperCase()] || code.toUpperCase();
}

function kycFromIdentity(row: {
  identity_submitted_at: string | null;
  bvn_last4: string | null;
  identity_country: string | null;
}) {
  if (row.identity_submitted_at && row.bvn_last4) return "Approved" as const;
  if (row.identity_submitted_at) return "Pending" as const;
  return "Not started" as const;
}

function uiStatus(accountStatus: string) {
  return accountStatus === "suspended" || accountStatus === "banned" ? "Frozen" : "Active";
}

function serializeListUser(row: UserListRow) {
  const usd = Number(row.wallet_usd_available || 0);
  const ngn = Number(row.wallet_ngn_available || 0);
  const invCount = Number(row.investments_count || 0);
  const buyCount = Number(row.purchases_count || 0);
  let segment: "investor" | "buyer" | "both" = "buyer";
  if (invCount > 0 && buyCount > 0) segment = "both";
  else if (invCount > 0) segment = "investor";
  else if (buyCount > 0) segment = "buyer";

  return {
    id: row.user_id,
    userCode: row.user_id.slice(0, 8).toUpperCase(),
    name: row.name,
    email: row.email,
    phone: row.phone_number || "",
    initials: initials(row.name),
    avatarColor: avatarColor(row.user_id),
    country: countryLabel(row.identity_country),
    countryCode: (row.identity_country || "").toUpperCase() || "—",
    kyc: kycFromIdentity(row),
    walletUsd: money(usd, "USD"),
    walletNgn: money(ngn, "NGN"),
    usdLocked: money(Number(row.wallet_usd_locked || 0), "USD"),
    usdPending: money(Number(row.wallet_usd_pending || 0), "USD"),
    ngnLocked: money(Number(row.wallet_ngn_locked || 0), "NGN"),
    ngnPending: money(Number(row.wallet_ngn_pending || 0), "NGN"),
    usdBank: "—",
    ngnBank: "—",
    investmentsCount: invCount,
    investmentsValue: `${invCount}`,
    joined: row.created_at,
    lastSignIn: row.updated_at,
    displayCurrency: row.display_currency === "USD" ? "USD" : "NGN",
    status: uiStatus(row.account_status),
    accountStatus: row.account_status,
    role: row.role,
    emailVerified: row.email_verified,
    segment,
    verificationNote:
      row.bvn_last4 != null
        ? `BVN ending ${row.bvn_last4}`
        : "No identity submitted yet",
    riskNote: "",
    profilePicture: row.profile_picture,
  };
}

router.get("/", async (req: AuthRequest, res: Response) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const statusFilter =
      typeof req.query.status === "string" ? req.query.status.toLowerCase() : "";
    const segment =
      typeof req.query.segment === "string" ? req.query.segment.toLowerCase() : "all";
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const params: unknown[] = [];
    const where: string[] = [`u.role = 'user'`];

    if (q) {
      params.push(`%${q}%`);
      where.push(
        `(lower(u.name) like $${params.length} or lower(u.email) like $${params.length} or coalesce(u.phone_number,'') like $${params.length} or u.user_id::text like $${params.length})`
      );
    }

    if (statusFilter === "active") {
      where.push(`u.account_status = 'active'`);
    } else if (statusFilter === "frozen" || statusFilter === "suspended") {
      where.push(`u.account_status in ('suspended', 'banned')`);
    }

    if (segment === "investors") {
      where.push(
        `exists (select 1 from investments i where i.user_id = u.user_id and i.status = 'active')`
      );
    } else if (segment === "buyers") {
      where.push(
        `exists (select 1 from purchases p where p.user_id = u.user_id and p.category = 'Courses')`
      );
    } else if (segment === "frozen") {
      where.push(`u.account_status in ('suspended', 'banned')`);
    }

    const whereSql = where.length ? `where ${where.join(" and ")}` : "";

    const rows = await query<UserListRow>(
      `select
         u.user_id, u.name, u.email, u.phone_number, u.role, u.email_verified,
         u.account_status, u.profile_picture, u.identity_country, u.bvn_last4,
         u.identity_submitted_at, u.display_currency, u.created_at, u.updated_at,
         w_usd.available as wallet_usd_available,
         w_usd.locked as wallet_usd_locked,
         w_usd.pending as wallet_usd_pending,
         w_ngn.available as wallet_ngn_available,
         w_ngn.locked as wallet_ngn_locked,
         w_ngn.pending as wallet_ngn_pending,
         (select count(*)::text from investments i where i.user_id = u.user_id) as investments_count,
         (select count(*)::text from purchases p where p.user_id = u.user_id and p.category = 'Courses') as purchases_count
       from users u
       left join wallets w_usd on w_usd.user_id = u.user_id and w_usd.currency = 'USD'
       left join wallets w_ngn on w_ngn.user_id = u.user_id and w_ngn.currency = 'NGN'
       ${whereSql}
       order by u.created_at desc
       limit ${limit} offset ${offset}`,
      params
    );

    const meta = await queryOne<{
      total: string;
      frozen: string;
      investors: string;
      buyers: string;
    }>(
      `select
         (select count(*)::text from users where role = 'user') as total,
         (select count(*)::text from users where role = 'user' and account_status in ('suspended','banned')) as frozen,
         (select count(distinct user_id)::text from investments where status = 'active') as investors,
         (select count(distinct user_id)::text from purchases where category = 'Courses') as buyers`
    );

    res.json({
      success: true,
      data: {
        users: rows.map(serializeListUser),
        meta: {
          total: Number(meta?.total || 0),
          frozen: Number(meta?.frozen || 0),
          investors: Number(meta?.investors || 0),
          buyers: Number(meta?.buyers || 0),
        },
      },
    });
  } catch (error) {
    console.error("Admin list users error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/export/csv", async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await query<{
      user_id: string;
      name: string;
      email: string;
      phone_number: string | null;
      account_status: string;
      identity_country: string | null;
      created_at: string;
    }>(
      `select user_id, name, email, phone_number, account_status, identity_country, created_at
       from users where role = 'user' order by created_at desc limit 5000`
    );
    const header = "user_id,name,email,phone,account_status,country,joined";
    const lines = rows.map((r) =>
      [r.user_id, r.name, r.email, r.phone_number || "", r.account_status, r.identity_country || "", r.created_at]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(",")
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="users.csv"');
    res.send([header, ...lines].join("\n"));
  } catch (error) {
    console.error("Admin users csv error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/:userId", async (req: AuthRequest, res: Response) => {
  try {
    const userId = String(req.params.userId || "");
    const row = await queryOne<UserListRow>(
      `select
         u.user_id, u.name, u.email, u.phone_number, u.role, u.email_verified,
         u.account_status, u.profile_picture, u.identity_country, u.bvn_last4,
         u.identity_submitted_at, u.display_currency, u.created_at, u.updated_at,
         w_usd.available as wallet_usd_available,
         w_usd.locked as wallet_usd_locked,
         w_usd.pending as wallet_usd_pending,
         w_ngn.available as wallet_ngn_available,
         w_ngn.locked as wallet_ngn_locked,
         w_ngn.pending as wallet_ngn_pending,
         (select count(*)::text from investments i where i.user_id = u.user_id) as investments_count,
         (select count(*)::text from purchases p where p.user_id = u.user_id and p.category = 'Courses') as purchases_count
       from users u
       left join wallets w_usd on w_usd.user_id = u.user_id and w_usd.currency = 'USD'
       left join wallets w_ngn on w_ngn.user_id = u.user_id and w_ngn.currency = 'NGN'
       where u.user_id = $1`,
      [userId]
    );
    if (!row) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    await ensureUserWallets(userId);
    const wallets = await getUserWallets(userId);

    const investments = await query<{
      investment_id: string;
      reference: string;
      portfolio_name: string;
      currency: string;
      principal: string;
      projected_maturity: string;
      status: string;
      tenure_years: number;
      matures_at: string;
    }>(
      `select investment_id, reference, portfolio_name, currency, principal,
              projected_maturity, status, tenure_years, matures_at
       from investments where user_id = $1 order by created_at desc limit 50`,
      [userId]
    );

    const purchases = await query<{
      purchase_id: string;
      title: string;
      amount: string;
      currency: string;
      access_status: string | null;
      status: string;
      google_email: string | null;
      access_ends_at: string | null;
      created_at: string;
      category: string;
    }>(
      `select purchase_id, title, amount, currency, access_status, status,
              google_email, access_ends_at, created_at, category
       from purchases where user_id = $1 order by created_at desc limit 50`,
      [userId]
    );

    const ledger = await query<{
      reference: string;
      entry_type: string;
      amount: string;
      currency: string;
      description: string | null;
      created_at: string;
    }>(
      `select reference, entry_type, amount, currency, description, created_at
       from wallet_ledger where user_id = $1 order by created_at desc limit 40`,
      [userId]
    );

    const user = serializeListUser(row);
    res.json({
      success: true,
      data: {
        user: {
          ...user,
          investments: investments.map((i) => ({
            name: i.portfolio_name,
            meta: `${i.reference} · ${i.tenure_years} yrs`,
            principal: money(Number(i.principal), i.currency as "USD" | "NGN"),
            valueToday: money(Number(i.projected_maturity), i.currency as "USD" | "NGN"),
            maturity: i.matures_at,
            status: i.status === "matured" ? "Matured" : "Active",
          })),
          purchases: purchases.map((p) => ({
            product: p.title,
            meta: p.google_email || p.category,
            amount: money(Number(p.amount), p.currency as "USD" | "NGN"),
            payment:
              p.access_status === "expired" || p.status === "Expired"
                ? "Expired"
                : p.status === "Payment failed"
                  ? "Renewal failed"
                  : "Paid",
            accessTitle: p.access_status || p.status,
            accessNote: p.access_ends_at
              ? `Until ${new Date(p.access_ends_at).toLocaleDateString()}`
              : "Lifetime / open",
          })),
          transactions: ledger.map((l) => ({
            reference: l.reference,
            type: l.description || l.entry_type,
            amount: `${l.entry_type === "debit" ? "-" : "+"}${money(
              Number(l.amount),
              l.currency as "USD" | "NGN"
            )}`,
            amountTone:
              l.entry_type === "debit"
                ? ("debit" as const)
                : l.entry_type === "credit"
                  ? ("credit" as const)
                  : ("neutral" as const),
            date: l.created_at,
            status: "Successful" as const,
          })),
          wallets: wallets.map(serializeWallet),
        },
      },
    });
  } catch (error) {
    console.error("Admin get user error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.patch("/:userId/status", async (req: AuthRequest, res: Response) => {
  try {
    const userId = String(req.params.userId || "");
    const next =
      req.body?.accountStatus === "active"
        ? "active"
        : req.body?.accountStatus === "banned"
          ? "banned"
          : req.body?.accountStatus === "suspended" || req.body?.freeze
            ? "suspended"
            : "";
    if (!next) {
      res.status(400).json({
        success: false,
        message: "accountStatus must be active, suspended, or banned",
      });
      return;
    }

    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    const updated = await queryOne<{ user_id: string; account_status: string }>(
      `update users set
         account_status = $1,
         token_version = coalesce(token_version, 0) + case when $1 in ('suspended','banned') then 1 else 0 end,
         updated_at = now()
       where user_id = $2 and role = 'user'
       returning user_id, account_status`,
      [next, userId]
    );
    if (!updated) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    res.json({
      success: true,
      message: `Account marked ${next}`,
      data: {
        userId: updated.user_id,
        accountStatus: updated.account_status,
        status: uiStatus(updated.account_status),
        reason,
        by: req.user!.email,
      },
    });
  } catch (error) {
    console.error("Admin status update error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/:userId/wallet-adjust", async (req: AuthRequest, res: Response) => {
  try {
    const userId = String(req.params.userId || "");
    const currency = req.body?.currency === "NGN" ? "NGN" : req.body?.currency === "USD" ? "USD" : "";
    const direction = req.body?.direction === "debit" ? "debit" : req.body?.direction === "credit" ? "credit" : "";
    const amount = Number(req.body?.amount);
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : "Admin wallet adjustment";

    if (!currency || !direction || !(amount > 0)) {
      res.status(400).json({
        success: false,
        message: "currency (USD|NGN), direction (credit|debit), and amount are required",
      });
      return;
    }

    const user = await queryOne<{ user_id: string }>(
      `select user_id from users where user_id = $1 and role = 'user'`,
      [userId]
    );
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    await ensureUserWallets(userId);
    const reference = `ADM-${Date.now().toString(36).toUpperCase()}-${crypto
      .randomBytes(2)
      .toString("hex")
      .toUpperCase()}`;

    const result =
      direction === "credit"
        ? await creditWallet({
            userId,
            currency,
            amount,
            reference,
            provider: "admin",
            description: reason,
            metadata: { by: req.user!.email, admin: true },
          })
        : await debitWallet({
            userId,
            currency,
            amount,
            reference,
            provider: "admin",
            description: reason,
            metadata: { by: req.user!.email, admin: true },
          });

    const wallets = await getUserWallets(userId);
    safeNotify(
      notifyUser({
        userId,
        kind: "money",
        category: "Wallet",
        icon: direction === "credit" ? "deposit" : "withdraw",
        title: direction === "credit" ? "Wallet credited" : "Wallet debited",
        body: `${currency} ${amount.toLocaleString()} ${direction === "credit" ? "was added to" : "was taken from"} your wallet. ${reason}`,
        href: "/wallet",
      })
    );
    res.json({
      success: true,
      message: `Wallet ${direction} applied`,
      data: {
        reference,
        wallet: serializeWallet(result.wallet),
        wallets: wallets.map(serializeWallet),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not adjust wallet";
    console.error("Admin wallet adjust error:", error);
    res.status(400).json({ success: false, message });
  }
});

export default router;
