import crypto from "crypto";
import { payments } from "../config/payments";

function requireFlutterwave() {
  const { secretKey, publicKey } = payments.flutterwave;
  if (!secretKey || !publicKey) {
    throw new Error("Flutterwave is not configured. Set FLUTTERWAVE_SECRET_KEY and FLUTTERWAVE_PUBLIC_KEY.");
  }
  return payments.flutterwave;
}

export type FlutterwaveInitResult = {
  link: string;
  tx_ref: string;
  flw_ref?: string | null;
};

export async function initializeFlutterwavePayment(input: {
  txRef: string;
  amount: number;
  currency: "NGN" | "USD";
  email: string;
  name: string;
  redirectUrl: string;
  meta?: Record<string, unknown>;
}): Promise<FlutterwaveInitResult> {
  const { secretKey } = requireFlutterwave();

  const response = await fetch("https://api.flutterwave.com/v3/payments", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      tx_ref: input.txRef,
      amount: input.amount,
      currency: input.currency,
      redirect_url: input.redirectUrl,
      customer: {
        email: input.email,
        name: input.name,
      },
      customizations: {
        title: "Glowbe Nexus",
        description: `${input.currency} wallet top-up`,
      },
      meta: input.meta || {},
    }),
  });

  const payload = (await response.json()) as {
    status?: string;
    message?: string;
    data?: { link?: string; flw_ref?: string };
  };

  if (!response.ok || payload.status !== "success" || !payload.data?.link) {
    throw new Error(payload.message || "Flutterwave initialize failed");
  }

  return {
    link: payload.data.link,
    tx_ref: input.txRef,
    flw_ref: payload.data.flw_ref || null,
  };
}

export type FlutterwaveVerifyResult = {
  status: "successful" | "failed" | "pending" | string;
  tx_ref: string;
  flw_ref: string | null;
  amount: number;
  currency: string;
  charged_amount: number;
  processor_response: string | null;
};

export async function verifyFlutterwaveByReference(txRef: string): Promise<FlutterwaveVerifyResult> {
  const { secretKey } = requireFlutterwave();
  const response = await fetch(
    `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`,
    {
      headers: { Authorization: `Bearer ${secretKey}` },
    }
  );

  const payload = (await response.json()) as {
    status?: string;
    message?: string;
    data?: {
      status?: string;
      tx_ref?: string;
      flw_ref?: string;
      amount?: number;
      currency?: string;
      charged_amount?: number;
      processor_response?: string;
    };
  };

  if (!response.ok || payload.status !== "success" || !payload.data) {
    throw new Error(payload.message || "Flutterwave verify failed");
  }

  const data = payload.data;
  return {
    status: String(data.status || "pending").toLowerCase(),
    tx_ref: String(data.tx_ref || txRef),
    flw_ref: data.flw_ref || null,
    amount: Number(data.amount || 0),
    currency: String(data.currency || "NGN").toUpperCase(),
    charged_amount: Number(data.charged_amount || data.amount || 0),
    processor_response: data.processor_response || null,
  };
}

/** Flutterwave sends `verif-hash` = secret hash from dashboard (FLW_SECRET_HASH) or secret key. */
export function verifyFlutterwaveWebhookSignature(
  headers: Record<string, string | string[] | undefined>
) {
  const expected =
    process.env.FLUTTERWAVE_SECRET_HASH?.trim() ||
    process.env.FLW_SECRET_HASH?.trim() ||
    payments.flutterwave.secretKey;
  if (!expected) return false;

  const header = headers["verif-hash"] ?? headers["Verif-Hash"];
  const got = Array.isArray(header) ? header[0] : header;
  if (!got) return process.env.NODE_ENV !== "production";

  const left = Buffer.from(expected);
  const right = Buffer.from(got);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
