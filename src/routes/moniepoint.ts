import express, { Request, Response } from "express";
import { query, queryOne } from "../config/database";
import { paymentProvidersReady } from "../config/payments";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { authStrictLimiter } from "../middleware/rateLimit";
import {
  pickMoniepointAccount,
  reserveMoniepointAccount,
  verifyMoniepointWebhookSignature,
} from "../services/moniepointService";
import { creditWallet, ensureUserWallets } from "../services/walletService";

const router = express.Router();

type VirtualAccountRow = {
  virtual_account_id: string;
  user_id: string;
  provider: string;
  currency: string;
  account_reference: string;
  account_number: string;
  account_name: string;
  bank_name: string;
  bank_code: string | null;
  status: string;
};

type PublicUserLite = {
  user_id: string;
  name: string;
  email: string;
};

function serializeAccount(row: VirtualAccountRow) {
  return {
    provider: "moniepoint" as const,
    currency: "NGN" as const,
    bankName: row.bank_name,
    bankCode: row.bank_code,
    accountNumber: row.account_number,
    accountName: row.account_name,
    accountReference: row.account_reference,
    displayNumber: row.account_number.replace(/(\d{4})(?=\d)/g, "$1 ").trim(),
    status: row.status,
  };
}

router.get("/status", (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: { configured: paymentProvidersReady().moniepoint },
  });
});

/**
 * Get or create the user's dedicated Moniepoint NGN virtual account.
 * Body/query may include bvn or nin on first creation (required by Monnify).
 */
router.post("/account", authenticateToken, authStrictLimiter, async (req: AuthRequest, res: Response) => {
  try {
    if (!paymentProvidersReady().moniepoint) {
      res.status(503).json({
        success: false,
        message:
          "Moniepoint is not configured yet. Add MONIEPOINT_API_KEY, MONIEPOINT_SECRET_KEY, and MONIEPOINT_CONTRACT_CODE.",
      });
      return;
    }

    await ensureUserWallets(req.user!.id);

    const existing = await queryOne<VirtualAccountRow>(
      `select virtual_account_id, user_id, provider, currency, account_reference,
              account_number, account_name, bank_name, bank_code, status
       from virtual_accounts
       where user_id = $1 and provider = 'moniepoint' and currency = 'NGN'`,
      [req.user!.id]
    );

    if (existing && existing.status === "active") {
      res.json({ success: true, data: { account: serializeAccount(existing), created: false } });
      return;
    }

    const bvn = typeof req.body?.bvn === "string" ? req.body.bvn.replace(/\D/g, "") : "";
    const nin = typeof req.body?.nin === "string" ? req.body.nin.replace(/\D/g, "") : "";
    if (!bvn && !nin) {
      res.status(400).json({
        success: false,
        message: "BVN or NIN is required to create your dedicated Moniepoint account.",
        field: "bvn",
      });
      return;
    }

    const user = await queryOne<PublicUserLite>(
      `select user_id, name, email from users where user_id = $1`,
      [req.user!.id]
    );
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    const accountReference = `GNX-${user.user_id.replace(/-/g, "").slice(0, 24)}`;
    const reserved = await reserveMoniepointAccount({
      accountReference,
      accountName: `Glowbe Nexus / ${user.name}`.slice(0, 100),
      customerEmail: user.email,
      customerName: user.name,
      bvn: bvn || undefined,
      nin: nin || undefined,
    });

    const primary = pickMoniepointAccount(reserved.accounts);
    if (!primary) {
      res.status(502).json({ success: false, message: "Could not reserve a Moniepoint account" });
      return;
    }

    const saved = await queryOne<VirtualAccountRow>(
      `insert into virtual_accounts (
         user_id, provider, currency, account_reference, account_number, account_name,
         bank_name, bank_code, status, provider_payload
       ) values ($1, 'moniepoint', 'NGN', $2, $3, $4, $5, $6, 'active', $7::jsonb)
       on conflict (user_id, provider, currency) do update set
         account_reference = excluded.account_reference,
         account_number = excluded.account_number,
         account_name = excluded.account_name,
         bank_name = excluded.bank_name,
         bank_code = excluded.bank_code,
         status = 'active',
         provider_payload = excluded.provider_payload,
         updated_at = now()
       returning virtual_account_id, user_id, provider, currency, account_reference,
                 account_number, account_name, bank_name, bank_code, status`,
      [
        user.user_id,
        reserved.accountReference,
        primary.accountNumber,
        primary.accountName,
        primary.bankName,
        primary.bankCode || "50515",
        JSON.stringify(reserved.raw),
      ]
    );

    res.status(201).json({
      success: true,
      message: "Dedicated Moniepoint account ready",
      data: { account: serializeAccount(saved!), created: true },
    });
  } catch (error) {
    console.error("Moniepoint account error:", error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : "Could not create Moniepoint account",
    });
  }
});

router.get("/account", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const existing = await queryOne<VirtualAccountRow>(
      `select virtual_account_id, user_id, provider, currency, account_reference,
              account_number, account_name, bank_name, bank_code, status
       from virtual_accounts
       where user_id = $1 and provider = 'moniepoint' and currency = 'NGN' and status = 'active'`,
      [req.user!.id]
    );

    if (!existing) {
      res.status(404).json({
        success: false,
        message: "No dedicated Moniepoint account yet. Create one with your BVN or NIN.",
      });
      return;
    }

    res.json({ success: true, data: { account: serializeAccount(existing) } });
  } catch (error) {
    console.error("Get Moniepoint account error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;

/** Mount with express.raw before JSON parser. */
export async function moniepointWebhookHandler(req: Request, res: Response) {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));

    if (!verifyMoniepointWebhookSignature(rawBody, req.headers as Record<string, string | string[] | undefined>)) {
      res.status(401).json({ success: false, message: "Invalid signature" });
      return;
    }

    const event = JSON.parse(rawBody.toString("utf8")) as {
      eventType?: string;
      eventData?: {
        product?: { reference?: string; type?: string };
        transactionReference?: string;
        paymentReference?: string;
        amountPaid?: number;
        currency?: string;
        paymentStatus?: string;
        paymentMethod?: string;
        customer?: { email?: string; name?: string };
        destinationAccountInformation?: {
          accountNumber?: string;
          bankName?: string;
          bankCode?: string;
        };
      };
    };

    // Acknowledge immediately; fulfillment is idempotent via ledger reference uniqueness.
    res.status(200).json({ success: true });

    if (event.eventType !== "SUCCESSFUL_TRANSACTION") return;
    const data = event.eventData;
    if (!data || data.product?.type !== "RESERVED_ACCOUNT") return;
    if (data.paymentStatus && data.paymentStatus !== "PAID") return;

    const accountReference = data.product?.reference;
    const txRef = data.transactionReference || data.paymentReference;
    const amountPaid = Number(data.amountPaid);
    const currency = String(data.currency || "NGN").toUpperCase();

    if (!accountReference || !txRef || !Number.isFinite(amountPaid) || amountPaid <= 0) return;
    if (currency !== "NGN") {
      console.warn("Ignoring non-NGN Moniepoint credit", { currency, txRef });
      return;
    }

    const account = await queryOne<VirtualAccountRow>(
      `select virtual_account_id, user_id, provider, currency, account_reference,
              account_number, account_name, bank_name, bank_code, status
       from virtual_accounts
       where account_reference = $1 and provider = 'moniepoint'`,
      [accountReference]
    );
    if (!account) {
      console.warn("Moniepoint webhook for unknown account reference", accountReference);
      return;
    }

    await ensureUserWallets(account.user_id);

    const credit = await creditWallet({
      userId: account.user_id,
      currency: "NGN",
      amount: amountPaid,
      reference: txRef,
      provider: "moniepoint",
      description: "Wallet topup via Moniepoint bank transfer",
      metadata: {
        account_reference: accountReference,
        payment_method: data.paymentMethod,
        destination: data.destinationAccountInformation || null,
      },
    });

    await query(
      `insert into payment_intents (
         user_id, currency, amount, provider, channel, status, reference, provider_reference,
         credited_at, metadata
       ) values ($1, 'NGN', $2, 'moniepoint', 'bank_transfer', 'success', $3, $4, now(), $5::jsonb)
       on conflict (reference) do update set
         status = 'success',
         provider_reference = excluded.provider_reference,
         credited_at = coalesce(payment_intents.credited_at, now()),
         updated_at = now()`,
      [
        account.user_id,
        amountPaid,
        txRef,
        data.paymentReference || txRef,
        JSON.stringify({
          account_reference: accountReference,
          created: credit.created,
          source: "webhook",
        }),
      ]
    );
  } catch (error) {
    console.error("Moniepoint webhook error:", error);
    if (!res.headersSent) {
      res.status(400).json({ success: false, message: "Invalid webhook payload" });
    }
  }
}
