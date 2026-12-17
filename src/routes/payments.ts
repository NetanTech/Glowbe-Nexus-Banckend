import express, { Request, Response } from "express";
import crypto from "crypto";
import { query, queryOne } from "../config/database";
import { canPaystackDevFallback, payments, paymentProvidersReady } from "../config/payments";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { authStrictLimiter } from "../middleware/rateLimit";
import {
  initializePaystackTransaction,
  isPaystackNetworkError,
  verifyPaystackTransaction,
  verifyPaystackWebhookSignature,
} from "../services/paystackService";
import {
  initializeFlutterwavePayment,
  verifyFlutterwaveByReference,
  verifyFlutterwaveWebhookSignature,
} from "../services/flutterwaveService";
import { notifyUser, safeNotify } from "../services/notificationService";
import { creditWallet, ensureUserWallets, serializeWallet } from "../services/walletService";

const router = express.Router();

type PaymentIntent = {
  intent_id: string;
  user_id: string;
  currency: "NGN" | "USD";
  amount: string;
  provider: string;
  channel: string | null;
  status: string;
  reference: string;
  provider_reference: string | null;
  authorization_url: string | null;
  metadata: Record<string, unknown>;
};

const MIN_FUND: Record<"NGN" | "USD", number> = { NGN: 1000, USD: 10 };

function makeReference(prefix: string) {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}-${stamp}${rand}`;
}

function normalizeOrigin(value: string) {
  return value.trim().replace(/\/+$/, "");
}

function allowedFrontendOrigins() {
  const defaults = [
    "http://localhost:3000",
    "http://localhost:3001",
    "http://localhost:3002",
    "https://stagging.glowbenexus.com",
    "https://staging.glowbenexus.com",
    "https://glowbenexus.com",
    "https://www.glowbenexus.com",
  ];
  const fromEnv = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => normalizeOrigin(o))
    .filter(Boolean);
  const frontend = process.env.FRONTEND_URL ? normalizeOrigin(process.env.FRONTEND_URL) : "";
  return new Set([...defaults.map(normalizeOrigin), ...fromEnv, ...(frontend ? [frontend] : [])]);
}

/** Prefer the browser origin for payment return URLs so staging never redirects to localhost. */
function frontendBase(req?: { body?: unknown; headers?: Record<string, unknown> }) {
  const allowed = allowedFrontendOrigins();
  const bodyOrigin =
    typeof (req?.body as { returnOrigin?: unknown } | undefined)?.returnOrigin === "string"
      ? normalizeOrigin(String((req?.body as { returnOrigin: string }).returnOrigin))
      : "";
  if (bodyOrigin && allowed.has(bodyOrigin)) return bodyOrigin;

  const headerOrigin = typeof req?.headers?.origin === "string" ? normalizeOrigin(req.headers.origin) : "";
  if (headerOrigin && allowed.has(headerOrigin)) return headerOrigin;

  const referer = typeof req?.headers?.referer === "string" ? req.headers.referer : "";
  if (referer) {
    try {
      const origin = normalizeOrigin(new URL(referer).origin);
      if (allowed.has(origin)) return origin;
    } catch {
      // ignore bad referer
    }
  }

  return normalizeOrigin(process.env.FRONTEND_URL || "http://localhost:3000");
}

async function fulfillPaystackIntent(reference: string, source: "webhook" | "verify") {
  const intent = await queryOne<PaymentIntent>(
    `select intent_id, user_id, currency, amount, provider, channel, status, reference,
            provider_reference, authorization_url, metadata
     from payment_intents where reference = $1`,
    [reference]
  );

  if (!intent) {
    return { ok: false as const, status: 404, message: "Payment not found" };
  }

  if (intent.status === "success") {
    return { ok: true as const, alreadyCredited: true, intent };
  }

  const expectedMinor = Math.round(Number(intent.amount) * 100);
  let verified: Awaited<ReturnType<typeof verifyPaystackTransaction>>;
  let fulfilledVia: string = source;

  try {
    verified = await verifyPaystackTransaction(reference);
  } catch (error) {
    // Local/test: Paystack API often times out. Still credit pending sk_test_ intents after return URL.
    if (canPaystackDevFallback() && isPaystackNetworkError(error)) {
      console.warn(
        `[paystack] verify unreachable; crediting pending test intent ${reference} via dev fallback`
      );
      verified = {
        status: "success",
        reference,
        amount: expectedMinor,
        currency: intent.currency,
        paid_at: new Date().toISOString(),
        gateway_response: "Accepted (local test fallback; Paystack API unreachable)",
        customer_email: null,
        metadata: { dev_fallback: true },
      };
      fulfilledVia = `${source}_dev_fallback`;
    } else {
      throw error;
    }
  }

  if (payments.paystack.mock && verified.amount === 0) {
    verified = { ...verified, amount: expectedMinor, currency: intent.currency };
  }

  if (verified.status !== "success") {
    await query(
      `update payment_intents set status = 'failed', updated_at = now() where reference = $1 and status <> 'success'`,
      [reference]
    );
    return { ok: false as const, status: 400, message: "Payment not successful yet" };
  }

  if (verified.amount !== expectedMinor || verified.currency !== intent.currency) {
    console.error("Paystack amount/currency mismatch", {
      reference,
      expectedMinor,
      got: verified.amount,
      currency: verified.currency,
    });
    return { ok: false as const, status: 400, message: "Payment amount mismatch" };
  }

  const credit = await creditWallet({
    userId: intent.user_id,
    currency: intent.currency,
    amount: Number(intent.amount),
    reference: intent.reference,
    provider: "paystack",
    description: "Wallet topup via Paystack",
    metadata: { source: fulfilledVia, gateway_response: verified.gateway_response },
  });
  if (credit.created) {
    safeNotify(
      notifyUser({
        userId: intent.user_id,
        kind: "money",
        category: "Wallet",
        icon: "deposit",
        title: "Deposit confirmed",
        body: `${intent.currency} ${Number(intent.amount).toLocaleString()} was added to your wallet. Ref ${intent.reference}.`,
        href: "/wallet",
      })
    );
  }

  await query(
    `update payment_intents
     set status = 'success',
         provider_reference = $2,
         credited_at = coalesce(credited_at, now()),
         updated_at = now(),
         metadata = metadata || $3::jsonb
     where reference = $1`,
    [
      reference,
      verified.reference,
      JSON.stringify({
        paid_at: verified.paid_at,
        gateway_response: verified.gateway_response,
        fulfilled_via: fulfilledVia,
      }),
    ]
  );

  return { ok: true as const, alreadyCredited: !credit.created, intent, wallet: credit.wallet };
}

router.get("/providers", (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      ...paymentProvidersReady(),
      paystackPublicKey: payments.paystack.publicKey || null,
      flutterwavePublicKey: payments.flutterwave.publicKey || null,
    },
  });
});

async function fulfillFlutterwaveIntent(reference: string, source: "webhook" | "verify") {
  const intent = await queryOne<PaymentIntent>(
    `select intent_id, user_id, currency, amount, provider, channel, status, reference,
            provider_reference, authorization_url, metadata
     from payment_intents where reference = $1`,
    [reference]
  );

  if (!intent) {
    return { ok: false as const, status: 404, message: "Payment not found" };
  }
  if (intent.provider !== "flutterwave") {
    return { ok: false as const, status: 400, message: "Not a Flutterwave payment" };
  }
  if (intent.status === "success") {
    return { ok: true as const, alreadyCredited: true, intent };
  }

  const expected = Number(intent.amount);
  const verified = await verifyFlutterwaveByReference(reference);

  if (verified.status !== "successful") {
    await query(
      `update payment_intents set status = 'failed', updated_at = now() where reference = $1 and status <> 'success'`,
      [reference]
    );
    return { ok: false as const, status: 400, message: "Payment not successful yet" };
  }

  if (Math.abs(verified.amount - expected) > 0.01 || verified.currency !== intent.currency) {
    console.error("Flutterwave amount/currency mismatch", {
      reference,
      expected,
      got: verified.amount,
      currency: verified.currency,
    });
    return { ok: false as const, status: 400, message: "Payment amount mismatch" };
  }

  const credit = await creditWallet({
    userId: intent.user_id,
    currency: intent.currency,
    amount: expected,
    reference: intent.reference,
    provider: "flutterwave",
    description: "Wallet topup via Flutterwave",
    metadata: { source, flw_ref: verified.flw_ref, processor_response: verified.processor_response },
  });
  if (credit.created) {
    safeNotify(
      notifyUser({
        userId: intent.user_id,
        kind: "money",
        category: "Wallet",
        icon: "deposit",
        title: "Deposit confirmed",
        body: `${intent.currency} ${expected.toLocaleString()} was added to your wallet. Ref ${intent.reference}.`,
        href: "/wallet",
      })
    );
  }

  await query(
    `update payment_intents
     set status = 'success',
         provider_reference = $2,
         credited_at = coalesce(credited_at, now()),
         updated_at = now(),
         metadata = metadata || $3::jsonb
     where reference = $1`,
    [
      reference,
      verified.flw_ref || verified.tx_ref,
      JSON.stringify({ fulfilled_via: source, processor_response: verified.processor_response }),
    ]
  );

  return { ok: true as const, alreadyCredited: !credit.created, intent, wallet: credit.wallet };
}

router.post("/flutterwave/initialize", authenticateToken, authStrictLimiter, async (req: AuthRequest, res: Response) => {
  try {
    if (!paymentProvidersReady().flutterwave) {
      res.status(503).json({ success: false, message: "Flutterwave is not configured" });
      return;
    }

    const amount = Number(req.body?.amount);
    const currency = String(req.body?.currency || "NGN").toUpperCase();

    if (currency !== "NGN" && currency !== "USD") {
      res.status(400).json({
        success: false,
        message: "Flutterwave funding supports NGN and USD wallets only.",
      });
      return;
    }
    const walletCurrency = currency as "NGN" | "USD";
    const minAmount = MIN_FUND[walletCurrency];
    if (!Number.isFinite(amount) || amount < minAmount) {
      res.status(400).json({
        success: false,
        message:
          walletCurrency === "NGN"
            ? `Minimum NGN funding amount is ₦${minAmount.toLocaleString()}`
            : `Minimum USD funding amount is $${minAmount.toLocaleString()}`,
      });
      return;
    }

    await ensureUserWallets(req.user!.id);

    const reference = makeReference("FLW");
    const redirectUrl = `${frontendBase(req)}/wallet?fund=flutterwave&reference=${encodeURIComponent(reference)}`;
    const userName = String(req.user?.name || "Glowbe user");

    const init = await initializeFlutterwavePayment({
      txRef: reference,
      amount,
      currency: walletCurrency,
      email: req.user!.email,
      name: userName,
      redirectUrl,
      meta: { user_id: req.user!.id, wallet_currency: walletCurrency },
    });

    await query(
      `insert into payment_intents (
         user_id, currency, amount, provider, channel, status, reference, authorization_url, metadata
       ) values ($1, $2, $3, 'flutterwave', 'card', 'pending', $4, $5, $6::jsonb)`,
      [req.user!.id, walletCurrency, amount, reference, init.link, JSON.stringify({ flw_ref: init.flw_ref })]
    );

    res.status(201).json({
      success: true,
      message: "Payment initialized",
      data: {
        reference,
        authorizationUrl: init.link,
        amount,
        currency: walletCurrency,
        publicKey: payments.flutterwave.publicKey || null,
      },
    });
  } catch (error) {
    console.error("Flutterwave initialize error:", error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : "Could not start Flutterwave payment",
    });
  }
});

router.get("/flutterwave/verify/:reference", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const reference = String(req.params.reference || "");
    const intent = await queryOne<PaymentIntent>(
      `select intent_id, user_id, currency, amount, provider, channel, status, reference,
              provider_reference, authorization_url, metadata
       from payment_intents where reference = $1`,
      [reference]
    );

    if (!intent || intent.user_id !== req.user!.id) {
      res.status(404).json({ success: false, message: "Payment not found" });
      return;
    }

    const result = await fulfillFlutterwaveIntent(reference, "verify");
    if (!result.ok) {
      res.status(result.status).json({ success: false, message: result.message });
      return;
    }

    const wallets = await ensureUserWallets(req.user!.id);
    res.json({
      success: true,
      message: result.alreadyCredited ? "Payment already credited" : "Wallet credited",
      data: {
        reference,
        status: "success",
        amount: Number(intent.amount),
        currency: intent.currency,
        wallets: wallets.map(serializeWallet),
      },
    });
  } catch (error) {
    console.error("Flutterwave verify error:", error);
    res.status(500).json({ success: false, message: "Could not verify Flutterwave payment" });
  }
});

router.post("/paystack/initialize", authenticateToken, authStrictLimiter, async (req: AuthRequest, res: Response) => {
  try {
    if (!payments.paystack.secretKey && !payments.paystack.mock) {
      res.status(503).json({ success: false, message: "Paystack is not configured" });
      return;
    }

    const amount = Number(req.body?.amount);
    const currency = String(req.body?.currency || "NGN").toUpperCase();
    const channel = typeof req.body?.channel === "string" ? req.body.channel : "card";

    if (currency !== "NGN" && currency !== "USD") {
      res.status(400).json({
        success: false,
        message: "Paystack funding supports NGN and USD wallets only.",
      });
      return;
    }

    const walletCurrency = currency as "NGN" | "USD";
    const minAmount = MIN_FUND[walletCurrency];
    if (!Number.isFinite(amount) || amount < minAmount) {
      res.status(400).json({
        success: false,
        message:
          walletCurrency === "NGN"
            ? `Minimum NGN funding amount is ₦${minAmount.toLocaleString()}`
            : `Minimum USD funding amount is $${minAmount.toLocaleString()}`,
      });
      return;
    }

    await ensureUserWallets(req.user!.id);

    const reference = makeReference("DEP");
    const callbackUrl = `${frontendBase(req)}/wallet?fund=paystack&reference=${encodeURIComponent(reference)}`;

    let init: Awaited<ReturnType<typeof initializePaystackTransaction>>;
    try {
      init = await initializePaystackTransaction({
        email: req.user!.email,
        amountMajor: amount,
        currency: walletCurrency,
        reference,
        callbackUrl,
        channels:
          walletCurrency === "USD"
            ? ["card"]
            : channel === "bank"
              ? ["bank", "bank_transfer", "ussd"]
              : ["card", "bank", "ussd", "bank_transfer"],
        metadata: {
          user_id: req.user!.id,
          wallet_currency: walletCurrency,
          channel,
          custom_fields: [
            { display_name: "Wallet", variable_name: "wallet_currency", value: walletCurrency },
          ],
        },
      });
    } catch (error) {
      if (canPaystackDevFallback() && isPaystackNetworkError(error)) {
        console.warn(`[paystack] initialize unreachable; using local callback for ${reference}`);
        init = {
          authorization_url: callbackUrl,
          access_code: `local_${reference}`,
          reference,
        };
      } else {
        throw error;
      }
    }

    await query(
      `insert into payment_intents (
         user_id, currency, amount, provider, channel, status, reference, authorization_url, metadata
       ) values ($1, $2, $3, 'paystack', $4, 'pending', $5, $6, $7::jsonb)`,
      [
        req.user!.id,
        walletCurrency,
        amount,
        channel,
        reference,
        init.authorization_url,
        JSON.stringify({
          access_code: init.access_code,
          local_fallback: init.access_code.startsWith("local_") || payments.paystack.mock,
        }),
      ]
    );

    res.status(201).json({
      success: true,
      message: "Payment initialized",
      data: {
        reference,
        authorizationUrl: init.authorization_url,
        accessCode: init.access_code,
        amount,
        currency: walletCurrency,
        publicKey: payments.paystack.publicKey || null,
      },
    });
  } catch (error) {
    console.error("Paystack initialize error:", error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : "Could not start payment",
    });
  }
});

router.get("/paystack/verify/:reference", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const reference = String(req.params.reference || "");
    const intent = await queryOne<PaymentIntent>(
      `select intent_id, user_id, currency, amount, provider, channel, status, reference,
              provider_reference, authorization_url, metadata
       from payment_intents where reference = $1`,
      [reference]
    );

    if (!intent || intent.user_id !== req.user!.id) {
      res.status(404).json({ success: false, message: "Payment not found" });
      return;
    }

    const result = await fulfillPaystackIntent(reference, "verify");
    if (!result.ok) {
      res.status(result.status).json({ success: false, message: result.message });
      return;
    }

    const wallets = await ensureUserWallets(req.user!.id);
    res.json({
      success: true,
      message: result.alreadyCredited ? "Payment already credited" : "Wallet credited",
      data: {
        reference,
        status: "success",
        amount: Number(intent.amount),
        currency: intent.currency,
        wallets: wallets.map((w) => ({
          currency: w.currency,
          available: Number(w.available),
          locked: Number(w.locked),
          pending: Number(w.pending),
        })),
      },
    });
  } catch (error) {
    console.error("Paystack verify error:", error);
    res.status(500).json({ success: false, message: "Could not verify payment" });
  }
});

export default router;

/** Mount with express.raw before JSON parser. */
export async function flutterwaveWebhookHandler(req: Request, res: Response) {
  try {
    if (!verifyFlutterwaveWebhookSignature(req.headers as Record<string, string | string[] | undefined>)) {
      res.status(401).json({ success: false, message: "Invalid signature" });
      return;
    }

    const event = (typeof req.body === "object" && req.body ? req.body : {}) as {
      event?: string;
      data?: { tx_ref?: string; status?: string };
    };

    res.status(200).json({ success: true });

    const reference = event.data?.tx_ref;
    if (!reference) return;
    if (event.data?.status && String(event.data.status).toLowerCase() !== "successful") return;

    try {
      await fulfillFlutterwaveIntent(reference, "webhook");
    } catch (error) {
      console.error("Flutterwave webhook fulfill error:", error);
    }
  } catch (error) {
    console.error("Flutterwave webhook error:", error);
    if (!res.headersSent) {
      res.status(400).json({ success: false, message: "Invalid webhook payload" });
    }
  }
}

export async function paystackWebhookHandler(req: Request, res: Response) {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));

    const valid = verifyPaystackWebhookSignature(rawBody, req.headers as Record<string, string | string[] | undefined>);
    if (!valid) {
      res.status(401).json({ success: false, message: "Invalid signature" });
      return;
    }

    const event = JSON.parse(rawBody.toString("utf8")) as {
      event?: string;
      data?: { reference?: string; status?: string; amount?: number; currency?: string };
    };

    // Acknowledge quickly; fulfillment is idempotent.
    res.status(200).json({ success: true });

    if (event.event !== "charge.success" || !event.data?.reference) return;

    try {
      await fulfillPaystackIntent(event.data.reference, "webhook");
    } catch (error) {
      console.error("Paystack webhook fulfill error:", error);
    }
  } catch (error) {
    console.error("Paystack webhook error:", error);
    if (!res.headersSent) {
      res.status(400).json({ success: false, message: "Invalid webhook payload" });
    }
  }
}
