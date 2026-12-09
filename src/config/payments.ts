/**
 * Payment provider credentials from env.
 * Secrets must never be sent to the frontend.
 *
 * Moniepoint dedicated accounts are issued via the Monnify API (TeamApt).
 */
export const payments = {
  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY?.trim() || "",
    publicKey: process.env.PAYSTACK_PUBLIC_KEY?.trim() || "",
    /** Skip live Paystack HTTP and credit from local intents (local/dev only). */
    mock: ["1", "true", "yes"].includes(
      String(process.env.PAYSTACK_MOCK || "").trim().toLowerCase()
    ),
  },
  flutterwave: {
    publicKey: process.env.FLUTTERWAVE_PUBLIC_KEY?.trim() || "",
    secretKey: process.env.FLUTTERWAVE_SECRET_KEY?.trim() || "",
    encryptionKey: process.env.FLUTTERWAVE_ENCRYPTION_KEY?.trim() || "",
  },
  moniepoint: {
    // Accept either MONIEPOINT_* or MONNIFY_* names
    apiKey:
      process.env.MONIEPOINT_API_KEY?.trim() ||
      process.env.MONNIFY_API_KEY?.trim() ||
      "",
    secretKey:
      process.env.MONIEPOINT_SECRET_KEY?.trim() ||
      process.env.MONNIFY_SECRET_KEY?.trim() ||
      "",
    contractCode:
      process.env.MONIEPOINT_CONTRACT_CODE?.trim() ||
      process.env.MONNIFY_CONTRACT_CODE?.trim() ||
      "",
    baseUrl: (
      process.env.MONIEPOINT_BASE_URL?.trim() ||
      process.env.MONNIFY_BASE_URL?.trim() ||
      "https://sandbox.monnify.com"
    ).replace(/\/+$/, ""),
  },
};

/** Test secret + non-production: allow local credit when Paystack API is unreachable. */
export function isPaystackTestMode() {
  const key = payments.paystack.secretKey;
  return key.startsWith("sk_test_") || payments.paystack.mock;
}

export function canPaystackDevFallback() {
  if (process.env.NODE_ENV === "production" && !payments.paystack.mock) return false;
  return isPaystackTestMode();
}

export function paymentProvidersReady() {
  return {
    paystack: Boolean(
      payments.paystack.mock ||
        (payments.paystack.secretKey && payments.paystack.publicKey)
    ),
    flutterwave: Boolean(
      payments.flutterwave.publicKey &&
        payments.flutterwave.secretKey &&
        payments.flutterwave.encryptionKey,
    ),
    moniepoint: Boolean(
      payments.moniepoint.apiKey &&
        payments.moniepoint.secretKey &&
        payments.moniepoint.contractCode,
    ),
  };
}
