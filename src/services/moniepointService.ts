import crypto from "crypto";
import { payments } from "../config/payments";

type MonnifyAuth = { accessToken: string; expiresAt: number };
let cachedAuth: MonnifyAuth | null = null;

/** Local SSL inspection can break Monnify leaf verify. Opt-in only via env. */
if (["1", "true", "yes"].includes(String(process.env.MONIEPOINT_TLS_INSECURE || "").trim().toLowerCase())) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

export type ReservedAccountBank = {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
};

export type ReservedAccountResult = {
  accountReference: string;
  accountName: string;
  currencyCode: string;
  customerEmail: string;
  customerName?: string;
  accounts: ReservedAccountBank[];
  raw: Record<string, unknown>;
};

function requireMoniepointConfig() {
  const { apiKey, secretKey, contractCode, baseUrl } = payments.moniepoint;
  if (!apiKey || !secretKey || !contractCode) {
    throw new Error(
      "Moniepoint/Monnify is not configured. Set MONIEPOINT_API_KEY, MONIEPOINT_SECRET_KEY, and MONIEPOINT_CONTRACT_CODE."
    );
  }
  return { apiKey, secretKey, contractCode, baseUrl };
}

async function getAccessToken() {
  const { apiKey, secretKey, baseUrl } = requireMoniepointConfig();
  if (cachedAuth && cachedAuth.expiresAt > Date.now() + 30_000) {
    return cachedAuth.accessToken;
  }

  const basic = Buffer.from(`${apiKey}:${secretKey}`).toString("base64");
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/json",
    },
  });

  const payload = (await response.json()) as {
    requestSuccessful?: boolean;
    responseMessage?: string;
    responseBody?: { accessToken?: string; expiresIn?: number };
  };

  const token = payload.responseBody?.accessToken;
  if (!response.ok || !payload.requestSuccessful || !token) {
    throw new Error(payload.responseMessage || "Monnify authentication failed");
  }

  const expiresInSec = Number(payload.responseBody?.expiresIn || 3500);
  cachedAuth = {
    accessToken: token,
    expiresAt: Date.now() + Math.max(60, expiresInSec - 60) * 1000,
  };
  return token;
}

async function monnifyFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const { baseUrl } = requireMoniepointConfig();
  const token = await getAccessToken();
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });

  const payload = (await response.json()) as {
    requestSuccessful?: boolean;
    responseMessage?: string;
    responseBody?: T;
  };

  if (!response.ok || !payload.requestSuccessful || !payload.responseBody) {
    throw new Error(payload.responseMessage || "Monnify request failed");
  }
  return payload.responseBody;
}

function parseReservedAccounts(
  raw: Record<string, unknown>,
  fallbackName: string
): ReservedAccountBank[] {
  const accountsRaw = Array.isArray(raw.accounts) ? raw.accounts : [];
  const accounts: ReservedAccountBank[] = accountsRaw.map((item) => {
    const row = item as Record<string, unknown>;
    return {
      bankCode: String(row.bankCode || ""),
      bankName: String(row.bankName || "Moniepoint MFB"),
      accountNumber: String(row.accountNumber || ""),
      accountName: String(row.accountName || fallbackName),
    };
  });

  // Some responses put the primary account at the top level
  if (accounts.length === 0 && raw.accountNumber) {
    accounts.push({
      bankCode: String(raw.bankCode || "50515"),
      bankName: String(raw.bankName || "Moniepoint MFB"),
      accountNumber: String(raw.accountNumber),
      accountName: String(raw.accountName || fallbackName),
    });
  }
  return accounts;
}

/**
 * Reserve a dedicated virtual account for NGN bank transfers.
 * Prefers Moniepoint MFB (50515). If that bank is unavailable in sandbox/live,
 * falls back to all partner banks Monnify returns.
 */
export async function reserveMoniepointAccount(input: {
  accountReference: string;
  accountName: string;
  customerEmail: string;
  customerName: string;
  bvn?: string;
  nin?: string;
}) {
  const { contractCode } = requireMoniepointConfig();
  if (!input.bvn && !input.nin) {
    throw new Error("BVN or NIN is required to create a dedicated Moniepoint account");
  }

  const base: Record<string, unknown> = {
    accountReference: input.accountReference,
    accountName: input.accountName,
    currencyCode: "NGN",
    contractCode,
    customerEmail: input.customerEmail,
    customerName: input.customerName,
  };
  if (input.bvn) base.bvn = input.bvn;
  if (input.nin) base.nin = input.nin;

  let raw: Record<string, unknown>;
  try {
    raw = await monnifyFetch<Record<string, unknown>>("/api/v2/bank-transfer/reserved-accounts", {
      method: "POST",
      body: JSON.stringify({
        ...base,
        getAllAvailableBanks: false,
        preferredBanks: ["50515"], // Moniepoint MFB
      }),
    });
  } catch (error) {
    // Sandbox often returns 503 when Moniepoint bank alone is requested.
    console.warn(
      "Moniepoint preferred bank reserve failed; falling back to all available banks:",
      error instanceof Error ? error.message : error
    );
    raw = await monnifyFetch<Record<string, unknown>>("/api/v2/bank-transfer/reserved-accounts", {
      method: "POST",
      body: JSON.stringify({
        ...base,
        getAllAvailableBanks: true,
      }),
    });
  }

  const accounts = parseReservedAccounts(raw, input.accountName);
  if (!accounts[0]?.accountNumber) {
    throw new Error("Monnify did not return an account number");
  }

  return {
    accountReference: String(raw.accountReference || input.accountReference),
    accountName: String(raw.accountName || input.accountName),
    currencyCode: String(raw.currencyCode || "NGN"),
    customerEmail: String(raw.customerEmail || input.customerEmail),
    customerName: input.customerName,
    accounts,
    raw,
  } satisfies ReservedAccountResult;
}

/** Prefer Moniepoint bank account from a multi-bank reservation. */
export function pickMoniepointAccount(accounts: ReservedAccountBank[]) {
  return (
    accounts.find((a) => a.bankCode === "50515" || /moniepoint/i.test(a.bankName)) ||
    accounts[0]
  );
}

/**
 * Production webhooks include `monnify-signature` = HMAC-SHA512(body, clientSecret).
 * Sandbox often omits the header; allow that only outside production.
 */
export function verifyMoniepointWebhookSignature(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>
) {
  const { secretKey } = requireMoniepointConfig();
  const header = headers["monnify-signature"] ?? headers["Monnify-Signature"];
  const signature = Array.isArray(header) ? header[0] : header;

  if (!signature) {
    return process.env.NODE_ENV !== "production";
  }

  const expected = crypto.createHmac("sha512", secretKey).update(rawBody).digest("hex");
  const left = Buffer.from(expected);
  const right = Buffer.from(signature);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
