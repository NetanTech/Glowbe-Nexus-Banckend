/**
 * Payment provider credentials from env.
 * Secrets must never be sent to the frontend.
 */
export const payments = {
  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY?.trim() || "",
    publicKey: process.env.PAYSTACK_PUBLIC_KEY?.trim() || "",
  },
  flutterwave: {
    publicKey: process.env.FLUTTERWAVE_PUBLIC_KEY?.trim() || "",
    secretKey: process.env.FLUTTERWAVE_SECRET_KEY?.trim() || "",
    encryptionKey: process.env.FLUTTERWAVE_ENCRYPTION_KEY?.trim() || "",
  },
  moniepoint: {
    apiKey: process.env.MONIEPOINT_API_KEY?.trim() || "",
  },
};

export function paymentProvidersReady() {
  return {
    paystack: Boolean(payments.paystack.secretKey && payments.paystack.publicKey),
    flutterwave: Boolean(
      payments.flutterwave.publicKey &&
        payments.flutterwave.secretKey &&
        payments.flutterwave.encryptionKey,
    ),
    moniepoint: Boolean(payments.moniepoint.apiKey),
  };
}
