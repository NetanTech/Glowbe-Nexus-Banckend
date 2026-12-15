import express, { Request, Response } from "express";
import { query, queryOne } from "../config/database";
import { paymentProvidersReady } from "../config/payments";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { authStrictLimiter } from "../middleware/rateLimit";
import { verifyMoniepointWebhookSignature } from "../services/moniepointService";
import { getMoniepointAccount, type VirtualAccountRow } from "../services/virtualAccountService";
import { creditWallet, ensureUserWallets } from "../services/walletService";

const router = express.Router();

router.get("/status", (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      configured: paymentProvidersReady().moniepoint,
      reservedAccountsEnabled: false,
      funding: ["paystack", "flutterwave"],
    },
  });
});

/**
 * Per-user Moniepoint reserved accounts are retired.
 * Funds settle to the Glowbe master account; balances live on wallets + wallet_ledger.
 * Webhook below still credits any legacy VA transfers that arrive.
 */
router.post("/account", authenticateToken, authStrictLimiter, async (_req: AuthRequest, res: Response) => {
  res.status(410).json({
    success: false,
    message:
      "Dedicated Moniepoint accounts are no longer issued. Fund your NGN or USD wallet with Paystack or Flutterwave.",
  });
});

router.get("/account", authenticateToken, async (_req: AuthRequest, res: Response) => {
  res.status(410).json({
    success: false,
    message:
      "Dedicated Moniepoint accounts are no longer issued. Fund your wallet with Paystack or Flutterwave.",
  });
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
