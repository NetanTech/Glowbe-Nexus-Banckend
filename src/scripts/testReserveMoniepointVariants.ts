/**
 * Retry sandbox reserved-account with a few payload variants after a 503.
 */
import "dotenv/config";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

function clean(value: string | undefined) {
  return (value || "").trim().replace(/^["']|["']$/g, "");
}

const apiKey = clean(process.env.MONIEPOINT_CLIENT_ID || process.env.MONIEPOINT_API_KEY || process.env.MONNIFY_API_KEY);
const secretKey = clean(process.env.MONIEPOINT_SECRET_KEY || process.env.MONNIFY_SECRET_KEY);
const contractCode = clean(process.env.MONIEPOINT_CONTRACT_CODE || process.env.MONNIFY_CONTRACT_CODE);
const baseUrl = clean(process.env.MONIEPOINT_BASE_URL || "https://sandbox.monnify.com").replace(/\/+$/, "");

async function login() {
  const basic = Buffer.from(`${apiKey}:${secretKey}`).toString("base64");
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json" },
  });
  const body = (await response.json()) as {
    requestSuccessful?: boolean;
    responseBody?: { accessToken?: string };
    responseMessage?: string;
  };
  if (!response.ok || !body.requestSuccessful || !body.responseBody?.accessToken) {
    throw new Error(body.responseMessage || "login failed");
  }
  return body.responseBody.accessToken;
}

async function reserve(token: string, label: string, payload: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/api/v2/bank-transfer/reserved-accounts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const body = (await response.json()) as {
    requestSuccessful?: boolean;
    responseMessage?: string;
    responseCode?: string;
    responseBody?: {
      accountReference?: string;
      status?: string;
      accounts?: Array<{ bankCode?: string; bankName?: string; accountNumber?: string }>;
      accountNumber?: string;
      bankName?: string;
      bankCode?: string;
    };
  };
  const accounts = body.responseBody?.accounts || [];
  const primary = accounts[0];
  console.log(
    JSON.stringify({
      label,
      status: response.status,
      requestSuccessful: Boolean(body.requestSuccessful),
      responseCode: body.responseCode || null,
      responseMessage: body.responseMessage || null,
      accountNumber: primary?.accountNumber || body.responseBody?.accountNumber || null,
      bankName: primary?.bankName || body.responseBody?.bankName || null,
      bankCode: primary?.bankCode || body.responseBody?.bankCode || null,
      accountsCount: accounts.length,
    })
  );
  return Boolean(body.requestSuccessful && (primary?.accountNumber || body.responseBody?.accountNumber));
}

async function main() {
  const token = await login();
  console.log(JSON.stringify({ step: "login", ok: true, baseUrl }));

  const stamp = Date.now();
  const variants: Array<{ label: string; payload: Record<string, unknown> }> = [
    {
      label: "moniepoint_preferred_50515",
      payload: {
        accountReference: `GNX-A-${stamp}`,
        accountName: "Glowbe Nexus Test A",
        currencyCode: "NGN",
        contractCode,
        customerEmail: `glowbe.a.${stamp}@example.com`,
        customerName: "Test User A",
        bvn: "21212121212",
        getAllAvailableBanks: false,
        preferredBanks: ["50515"],
      },
    },
    {
      label: "all_available_banks",
      payload: {
        accountReference: `GNX-B-${stamp}`,
        accountName: "Glowbe Nexus Test B",
        currencyCode: "NGN",
        contractCode,
        customerEmail: `glowbe.b.${stamp}@example.com`,
        customerName: "Test User B",
        bvn: "21212121212",
        getAllAvailableBanks: true,
      },
    },
    {
      label: "nin_instead_of_bvn",
      payload: {
        accountReference: `GNX-C-${stamp}`,
        accountName: "Glowbe Nexus Test C",
        currencyCode: "NGN",
        contractCode,
        customerEmail: `glowbe.c.${stamp}@example.com`,
        customerName: "Test User C",
        nin: "12034875601",
        getAllAvailableBanks: false,
        preferredBanks: ["50515"],
      },
    },
  ];

  let ok = false;
  for (const variant of variants) {
    ok = (await reserve(token, variant.label, variant.payload)) || ok;
    await new Promise((r) => setTimeout(r, 1500));
  }

  console.log(JSON.stringify({ verdict: ok ? "RESERVE_OK" : "RESERVE_FAILED" }));
  process.exit(ok ? 0 : 3);
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exit(1);
});
