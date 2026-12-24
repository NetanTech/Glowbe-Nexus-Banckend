import crypto from "crypto";
import { payments } from "../config/payments";

const PAYSTACK_BASE = "https://api.paystack.co";
const FETCH_TIMEOUT_MS = 25_000;

export type PaystackInitResult = {
  authorization_url: string;
  access_code: string;
  reference: string;
};

export type PaystackVerifyResult = {
  status: string;
  reference: string;
  amount: number;
  currency: string;
  paid_at: string | null;
  gateway_response: string | null;
  customer_email: string | null;
  metadata: Record<string, unknown>;
};

export function isPaystackNetworkError(error: unknown) {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  const cause = (error as Error & { cause?: { code?: string; name?: string } }).cause;
  return (
    msg.includes("fetch failed") ||
    msg.includes("timeout") ||
    msg.includes("network") ||
    cause?.code === "UND_ERR_CONNECT_TIMEOUT" ||
    cause?.name === "ConnectTimeoutError" ||
    cause?.code === "ENOTFOUND" ||
    cause?.code === "ECONNREFUSED" ||
    cause?.code === "ETIMEDOUT"
  );
}

function secretKey() {
  const key = payments.paystack.secretKey;
  if (!key && !payments.paystack.mock) throw new Error("PAYSTACK_SECRET_KEY is not configured");
  return key;
}

async function paystackFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${PAYSTACK_BASE}${path}`, {
    ...init,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  const payload = (await response.json()) as {
    status: boolean;
    message?: string;
    data?: T;
  };
  if (!response.ok || !payload.status || !payload.data) {
    throw new Error(payload.message || "Paystack request failed");
  }
  return payload.data;
}

/** Amount for Paystack must be in the smallest currency unit (kobo / cents). */
export function toPaystackAmount(amountMajor: number, currency: "NGN" | "USD") {
  if (currency !== "NGN" && currency !== "USD") {
    throw new Error("Paystack funding supports NGN and USD only");
  }
  return Math.round(amountMajor * 100);
}

export function fromPaystackAmount(amountMinor: number) {
  return amountMinor / 100;
}

export function canResolvePaystackAccounts() {
  return Boolean(payments.paystack.secretKey) && !payments.paystack.mock;
}

export async function resolvePaystackAccount(accountNumber: string, bankCode: string) {
  return paystackFetch<{ account_number: string; account_name: string }>(
    `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`
  );
}

export async function initializePaystackTransaction(input: {
  email: string;
  amountMajor: number;
  currency: "NGN" | "USD";
  reference: string;
  callbackUrl: string;
  metadata?: Record<string, unknown>;
  channels?: string[];
}) {
  if (payments.paystack.mock) {
    return {
      authorization_url: input.callbackUrl,
      access_code: `mock_${input.reference}`,
      reference: input.reference,
    } satisfies PaystackInitResult;
  }

  return paystackFetch<PaystackInitResult>("/transaction/initialize", {
    method: "POST",
    body: JSON.stringify({
      email: input.email,
      amount: String(toPaystackAmount(input.amountMajor, input.currency)),
      currency: input.currency,
      reference: input.reference,
      callback_url: input.callbackUrl,
      channels: input.channels || ["card", "bank", "ussd", "bank_transfer"],
      metadata: input.metadata || {},
    }),
  });
}

export async function verifyPaystackTransaction(reference: string) {
  if (payments.paystack.mock) {
    return {
      status: "success",
      reference,
      amount: 0,
      currency: "NGN",
      paid_at: new Date().toISOString(),
      gateway_response: "Mock payment (PAYSTACK_MOCK)",
      customer_email: null,
      metadata: { mock: true },
    } satisfies PaystackVerifyResult;
  }

  const data = await paystackFetch<{
    status: string;
    reference: string;
    amount: number;
    currency: string;
    paid_at?: string | null;
    gateway_response?: string | null;
    customer?: { email?: string };
    metadata?: Record<string, unknown>;
  }>(`/transaction/verify/${encodeURIComponent(reference)}`);

  return {
    status: data.status,
    reference: data.reference,
    amount: data.amount,
    currency: data.currency,
    paid_at: data.paid_at ?? null,
    gateway_response: data.gateway_response ?? null,
    customer_email: data.customer?.email ?? null,
    metadata: (data.metadata || {}) as Record<string, unknown>,
  } satisfies PaystackVerifyResult;
}

/**
 * Verify webhook authenticity.
 * Supports classic `x-paystack-signature` (HMAC of body with secret key)
 * and newer `Paystack-Signature` when PAYSTACK_WEBHOOK_SECRET is set.
 */
export function verifyPaystackWebhookSignature(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
  if (payments.paystack.mock) return true;

  const classic = headerValue(headers, "x-paystack-signature");
  if (classic) {
    const hash = crypto.createHmac("sha512", secretKey()).update(rawBody).digest("hex");
    return timingSafeEqualHex(hash, classic);
  }

  const modern = headerValue(headers, "paystack-signature");
  const webhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET?.trim();
  if (modern && webhookSecret) {
    return verifyModernPaystackSignature(rawBody, modern, webhookSecret);
  }

  return false;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string) {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

function timingSafeEqualHex(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function verifyModernPaystackSignature(rawBody: Buffer, header: string, secret: string) {
  const parts = header.split(",").map((p) => p.trim());
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of parts) {
    if (part.startsWith("t=")) timestamp = part.slice(2);
    if (part.startsWith("v1=")) {
      const value = part.slice(3);
      const sig = value.includes(":") ? value.split(":").slice(1).join(":") : value;
      signatures.push(sig);
    }
  }
  if (!timestamp || signatures.length === 0) return false;

  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > 300) return false;

  const signed = crypto
    .createHmac("sha512", secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest("hex");

  return signatures.some((sig) => timingSafeEqualHex(signed, sig));
}
