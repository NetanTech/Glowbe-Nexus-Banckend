import express, { Response } from "express";
import { query, queryOne } from "../config/database";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { authStrictLimiter } from "../middleware/rateLimit";
import { notifyUser, safeNotify } from "../services/notificationService";
import { canResolvePaystackAccounts, resolvePaystackAccount } from "../services/paystackService";
import { assertSensitiveTwoFa } from "../services/sensitiveTwoFa";
import { decryptSecret, encryptSecret } from "../utils/totp";

const router = express.Router();

export const NGN_BANKS = [
  { name: "Access Bank", code: "044" },
  { name: "First Bank of Nigeria", code: "011" },
  { name: "Guaranty Trust Bank (GTBank)", code: "058" },
  { name: "Kuda Microfinance Bank", code: "50211" },
  { name: "Moniepoint MFB", code: "50515" },
  { name: "OPay", code: "999992" },
  { name: "United Bank for Africa (UBA)", code: "033" },
  { name: "Zenith Bank", code: "057" },
] as const;

type PayoutRow = {
  payout_account_id: string;
  user_id: string;
  currency: "NGN" | "USD";
  kind: "bank" | "paypal";
  bank_name: string | null;
  bank_code: string | null;
  account_type: string | null;
  account_name: string;
  account_last4: string;
  details_encrypted: string;
  is_default: boolean;
  created_at: string;
};

function shortBank(name: string) {
  return name.match(/\(([^)]+)\)/)?.[1] ?? name.replace(/ (Bank|Microfinance Bank|MFB).*$/, " Bank").trim();
}

function maskEmail(email: string) {
  const [user, domain] = email.split("@");
  if (!user || !domain) return email;
  const head = user[0] || "";
  const tail = user.length > 1 ? user.slice(-1) : "";
  return `${head}•••••${tail}@${domain}`;
}

function formatAdded(value: string) {
  return new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" }).format(new Date(value));
}

function normalizeName(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function namesMatch(left: string, right: string) {
  const a = normalizeName(left);
  const b = normalizeName(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const at = a.split(" ");
  const bt = b.split(" ");
  return at.every((token) => bt.includes(token)) || bt.every((token) => at.includes(token));
}

function serialize(row: PayoutRow) {
  const added = formatAdded(row.created_at);
  let label = row.account_name;
  let detail = `${row.account_name} · added ${added}`;

  if (row.kind === "paypal") {
    let email = "";
    try {
      email = JSON.parse(decryptSecret(row.details_encrypted)).paypalEmail || "";
    } catch {
      email = "";
    }
    label = `PayPal · ${maskEmail(email)}`;
  } else if (row.currency === "USD") {
    label = `${row.bank_name || "Bank"} · ${row.account_type || "Account"} •••• ${row.account_last4}`;
    detail = `${row.account_name} · ACH · added ${added}`;
  } else {
    label = `${shortBank(row.bank_name || "Bank")} · •••• ${row.account_last4}`;
    detail = `${row.account_name} · added ${added}`;
  }

  return {
    id: row.payout_account_id,
    currency: row.currency,
    kind: row.kind,
    label,
    detail,
    accountName: row.account_name,
    last4: row.account_last4,
    bankName: row.bank_name,
    isDefault: row.is_default,
    createdAt: row.created_at,
  };
}

async function listAccounts(userId: string) {
  return query<PayoutRow>(
    `select * from payout_accounts where user_id = $1 order by currency, is_default desc, created_at desc`,
    [userId]
  );
}

router.use(authenticateToken);

router.get("/", async (req: AuthRequest, res: Response) => {
  try {
    const rows = await listAccounts(req.user!.id);
    res.json({ success: true, data: { accounts: rows.map(serialize), banks: NGN_BANKS } });
  } catch (error) {
    console.error("List payout accounts error:", error);
    res.status(500).json({ success: false, message: "Could not load payout accounts" });
  }
});

router.post("/resolve", authStrictLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const accountNumber = String(req.body?.accountNumber || "").replace(/\D/g, "");
    const bankCode = String(req.body?.bankCode || "").trim();
    const bank = NGN_BANKS.find((item) => item.code === bankCode);

    if (accountNumber.length !== 10) {
      res.status(400).json({ success: false, message: "Enter a 10-digit account number." });
      return;
    }
    if (!bank) {
      res.status(400).json({ success: false, message: "Choose a supported bank." });
      return;
    }

    const verifiedName = req.user!.name;
    let accountName = verifiedName;

    if (canResolvePaystackAccounts()) {
      try {
        const resolved = await resolvePaystackAccount(accountNumber, bank.code);
        accountName = resolved.account_name;
      } catch (error) {
        res.status(400).json({
          success: false,
          message: error instanceof Error ? error.message : "Could not confirm that account.",
        });
        return;
      }
    }

    const matched = namesMatch(accountName, verifiedName);
    res.json({
      success: true,
      data: { accountName, matched, verifiedName },
    });
  } catch (error) {
    console.error("Resolve payout account error:", error);
    res.status(500).json({ success: false, message: "Could not check that account right now." });
  }
});

router.post("/", authStrictLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const currency = String(req.body?.currency || "").toUpperCase();
    const kind = String(req.body?.kind || "bank");
    const twoFa = await assertSensitiveTwoFa(userId, req.body?.twoFaCode);
    if (twoFa.ok === false) {
      res.status(twoFa.status).json({ success: false, message: twoFa.message });
      return;
    }

    if (currency !== "NGN" && currency !== "USD") {
      res.status(400).json({ success: false, message: "Payout currency must be NGN or USD." });
      return;
    }
    if (kind !== "bank" && kind !== "paypal") {
      res.status(400).json({ success: false, message: "Choose a bank account or PayPal." });
      return;
    }
    if (currency === "NGN" && kind !== "bank") {
      res.status(400).json({ success: false, message: "NGN payouts use a Nigerian bank account." });
      return;
    }

    const verifiedName = req.user!.name;
    let accountName = verifiedName;
    let bankName: string | null = null;
    let bankCode: string | null = null;
    let accountType: string | null = null;
    let last4 = "";
    let details: Record<string, string> = {};

    if (kind === "paypal") {
      const paypalEmail = String(req.body?.paypalEmail || "").trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(paypalEmail)) {
        res.status(400).json({ success: false, message: "Enter a valid PayPal email." });
        return;
      }
      last4 = paypalEmail.slice(-4);
      details = { paypalEmail };
    } else {
      const accountNumber = String(req.body?.accountNumber || "").replace(/\D/g, "");
      bankName = String(req.body?.bankName || "").trim();
      accountType = String(req.body?.accountType || "").trim() || null;

      if (currency === "NGN") {
        bankCode = String(req.body?.bankCode || "").trim();
        const bank = NGN_BANKS.find((item) => item.code === bankCode);
        if (!bank) {
          res.status(400).json({ success: false, message: "Choose a supported bank." });
          return;
        }
        bankName = bank.name;
        if (accountNumber.length !== 10) {
          res.status(400).json({ success: false, message: "Enter a 10-digit account number." });
          return;
        }
        if (canResolvePaystackAccounts()) {
          try {
            const resolved = await resolvePaystackAccount(accountNumber, bank.code);
            accountName = resolved.account_name;
          } catch (error) {
            res.status(400).json({
              success: false,
              message: error instanceof Error ? error.message : "Could not confirm that account.",
            });
            return;
          }
        }
        if (!namesMatch(accountName, verifiedName)) {
          res.status(400).json({
            success: false,
            message: `${accountName} doesn't match ${verifiedName}. Use an account in your own name.`,
          });
          return;
        }
      } else {
        const routingNumber = String(req.body?.routingNumber || "").replace(/\D/g, "");
        const holderName = String(req.body?.holderName || "").trim();
        if (bankName.length < 2) {
          res.status(400).json({ success: false, message: "Enter the bank name." });
          return;
        }
        if (routingNumber.length !== 9) {
          res.status(400).json({ success: false, message: "Routing number must be 9 digits." });
          return;
        }
        if (accountNumber.length < 4 || accountNumber.length > 17) {
          res.status(400).json({ success: false, message: "Enter a valid account number." });
          return;
        }
        if (!namesMatch(holderName, verifiedName)) {
          res.status(400).json({
            success: false,
            message: `Account holder must match your name (${verifiedName}).`,
          });
          return;
        }
        accountName = holderName;
        details = { routingNumber, accountNumber };
      }

      last4 = accountNumber.slice(-4);
      details = { ...details, accountNumber };
    }

    const existing = await queryOne<{ count: string }>(
      `select count(*)::text as count from payout_accounts where user_id = $1 and currency = $2`,
      [userId, currency]
    );
    const makeDefault = Number(existing?.count || 0) === 0;

    const row = await queryOne<PayoutRow>(
      `insert into payout_accounts (
         user_id, currency, kind, bank_name, bank_code, account_type,
         account_name, account_last4, details_encrypted, is_default
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       returning *`,
      [
        userId,
        currency,
        kind,
        bankName,
        bankCode,
        accountType,
        accountName,
        last4,
        encryptSecret(JSON.stringify(details)),
        makeDefault,
      ]
    );

    safeNotify(
      notifyUser({
        userId,
        kind: "sensitive",
        category: "Security",
        icon: "monitor",
        title: "Payout account added",
        body: `${serialize(row!).label} was added to your ${currency} payout accounts.`,
        href: "/settings?tab=payout",
      })
    );

    res.status(201).json({ success: true, message: "Payout account added", data: { account: serialize(row!) } });
  } catch (error) {
    console.error("Add payout account error:", error);
    res.status(500).json({ success: false, message: "Could not add that payout account." });
  }
});

router.post("/:id/default", async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const row = await queryOne<PayoutRow>(
      `select * from payout_accounts where payout_account_id = $1 and user_id = $2`,
      [req.params.id, userId]
    );
    if (!row) {
      res.status(404).json({ success: false, message: "Payout account not found" });
      return;
    }

    await query(`update payout_accounts set is_default = false, updated_at = now() where user_id = $1 and currency = $2`, [
      userId,
      row.currency,
    ]);
    const updated = await queryOne<PayoutRow>(
      `update payout_accounts set is_default = true, updated_at = now()
       where payout_account_id = $1
       returning *`,
      [row.payout_account_id]
    );

    res.json({ success: true, message: "Default payout account updated", data: { account: serialize(updated!) } });
  } catch (error) {
    console.error("Default payout account error:", error);
    res.status(500).json({ success: false, message: "Could not update the default account." });
  }
});

router.post("/:id/remove", authStrictLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const twoFa = await assertSensitiveTwoFa(userId, req.body?.twoFaCode);
    if (twoFa.ok === false) {
      res.status(twoFa.status).json({ success: false, message: twoFa.message });
      return;
    }

    const row = await queryOne<PayoutRow>(
      `select * from payout_accounts where payout_account_id = $1 and user_id = $2`,
      [req.params.id, userId]
    );
    if (!row) {
      res.status(404).json({ success: false, message: "Payout account not found" });
      return;
    }

    await query(`delete from payout_accounts where payout_account_id = $1`, [row.payout_account_id]);

    if (row.is_default) {
      const next = await queryOne<{ payout_account_id: string }>(
        `select payout_account_id from payout_accounts
         where user_id = $1 and currency = $2
         order by created_at desc
         limit 1`,
        [userId, row.currency]
      );
      if (next) {
        await query(`update payout_accounts set is_default = true, updated_at = now() where payout_account_id = $1`, [
          next.payout_account_id,
        ]);
      }
    }

    safeNotify(
      notifyUser({
        userId,
        kind: "sensitive",
        category: "Security",
        icon: "monitor",
        title: "Payout account removed",
        body: `${serialize(row).label} was removed from your payout accounts.`,
        href: "/settings?tab=payout",
      })
    );

    const rows = await listAccounts(userId);
    res.json({ success: true, message: "Payout account removed", data: { accounts: rows.map(serialize) } });
  } catch (error) {
    console.error("Remove payout account error:", error);
    res.status(500).json({ success: false, message: "Could not remove that payout account." });
  }
});

export default router;
