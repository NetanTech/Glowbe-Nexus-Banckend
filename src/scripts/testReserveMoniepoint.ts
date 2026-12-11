/**
 * Sandbox-only: login + reserve a Moniepoint virtual account.
 * Does not print secrets. Uses TLS bypass for local SSL inspection.
 */
import "dotenv/config";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

function clean(value: string | undefined) {
  return (value || "").trim().replace(/^["']|["']$/g, "");
}

const apiKey = clean(process.env.MONIEPOINT_CLIENT_ID || process.env.MONIEPOINT_API_KEY || process.env.MONNIFY_API_KEY);
const secretKey = clean(
  process.env.MONIEPOINT_SECRET_KEY || process.env.MONNIFY_SECRET_KEY || process.env.MONIEPOINT_CLIENT_SECRET
);
const contractCode = clean(process.env.MONIEPOINT_CONTRACT_CODE || process.env.MONNIFY_CONTRACT_CODE);
const baseUrl = clean(process.env.MONIEPOINT_BASE_URL || process.env.MONNIFY_BASE_URL || "https://sandbox.monnify.com").replace(
  /\/+$/,
  ""
);

async function main() {
  if (!apiKey || !secretKey || !contractCode) {
    console.error(JSON.stringify({ ok: false, reason: "incomplete_config" }));
    process.exit(1);
  }

  console.log(
    JSON.stringify({
      step: "config",
      baseUrl,
      apiKeyPrefix: apiKey.slice(0, 8),
      hasSecret: true,
      hasContract: true,
      contractLen: contractCode.length,
    })
  );

  const basic = Buffer.from(`${apiKey}:${secretKey}`).toString("base64");
  const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/json",
    },
  });
  const loginBody = (await loginRes.json()) as {
    requestSuccessful?: boolean;
    responseMessage?: string;
    responseBody?: { accessToken?: string };
  };
  const token = loginBody.responseBody?.accessToken;
  if (!loginRes.ok || !loginBody.requestSuccessful || !token) {
    console.error(
      JSON.stringify({
        ok: false,
        step: "login",
        status: loginRes.status,
        responseMessage: loginBody.responseMessage || null,
      })
    );
    process.exit(2);
  }
  console.log(JSON.stringify({ step: "login", ok: true }));

  const accountReference = `GNX-TEST-${Date.now()}`;
  const reserveBody = {
    accountReference,
    accountName: "Glowbe Nexus / Test User",
    currencyCode: "NGN",
    contractCode,
    customerEmail: `glowbe.test.${Date.now()}@example.com`,
    customerName: "Test User",
    bvn: "21212121212",
    getAllAvailableBanks: false,
    preferredBanks: ["50515"],
  };

  const reserveRes = await fetch(`${baseUrl}/api/v2/bank-transfer/reserved-accounts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(reserveBody),
  });
  const reserveJson = (await reserveRes.json()) as {
    requestSuccessful?: boolean;
    responseMessage?: string;
    responseCode?: string;
    responseBody?: {
      accountReference?: string;
      accountName?: string;
      status?: string;
      accounts?: Array<{
        bankCode?: string;
        bankName?: string;
        accountNumber?: string;
        accountName?: string;
      }>;
      accountNumber?: string;
      bankCode?: string;
      bankName?: string;
    };
  };

  if (!reserveRes.ok || !reserveJson.requestSuccessful || !reserveJson.responseBody) {
    console.error(
      JSON.stringify({
        ok: false,
        step: "reserve",
        status: reserveRes.status,
        responseCode: reserveJson.responseCode || null,
        responseMessage: reserveJson.responseMessage || null,
      })
    );
    process.exit(3);
  }

  const body = reserveJson.responseBody;
  const accounts = Array.isArray(body.accounts) ? body.accounts : [];
  const primary =
    accounts.find((a) => a.bankCode === "50515" || /moniepoint/i.test(String(a.bankName || ""))) ||
    accounts[0] ||
    (body.accountNumber
      ? {
          bankCode: body.bankCode || "50515",
          bankName: body.bankName || "Moniepoint MFB",
          accountNumber: body.accountNumber,
          accountName: body.accountName,
        }
      : null);

  console.log(
    JSON.stringify(
      {
        ok: true,
        step: "reserve",
        accountReference: body.accountReference || accountReference,
        status: body.status || null,
        bankName: primary?.bankName || null,
        bankCode: primary?.bankCode || null,
        accountNumber: primary?.accountNumber || null,
        accountName: primary?.accountName || body.accountName || null,
        accountsCount: accounts.length,
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exit(1);
});
