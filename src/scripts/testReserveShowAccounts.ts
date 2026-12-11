import "dotenv/config";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

function clean(value: string | undefined) {
  return (value || "").trim().replace(/^["']|["']$/g, "");
}

async function main() {
  const apiKey = clean(process.env.MONIEPOINT_CLIENT_ID || process.env.MONIEPOINT_API_KEY);
  const secretKey = clean(process.env.MONIEPOINT_SECRET_KEY);
  const contractCode = clean(process.env.MONIEPOINT_CONTRACT_CODE);
  const baseUrl = clean(process.env.MONIEPOINT_BASE_URL || "https://sandbox.monnify.com").replace(/\/+$/, "");

  const basic = Buffer.from(`${apiKey}:${secretKey}`).toString("base64");
  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json" },
  });
  const loginBody = (await login.json()) as { responseBody?: { accessToken?: string } };
  const token = loginBody.responseBody?.accessToken;
  if (!token) throw new Error("login failed");

  const stamp = Date.now();
  const response = await fetch(`${baseUrl}/api/v2/bank-transfer/reserved-accounts`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      accountReference: `GNX-D-${stamp}`,
      accountName: "Glowbe Nexus Test D",
      currencyCode: "NGN",
      contractCode,
      customerEmail: `glowbe.d.${stamp}@example.com`,
      customerName: "Test User D",
      bvn: "21212121212",
      getAllAvailableBanks: true,
    }),
  });
  const body = (await response.json()) as {
    requestSuccessful?: boolean;
    responseMessage?: string;
    responseBody?: {
      accountReference?: string;
      status?: string;
      accounts?: Array<{ bankCode?: string; bankName?: string; accountNumber?: string; accountName?: string }>;
    };
  };
  console.log(
    JSON.stringify(
      {
        status: response.status,
        requestSuccessful: body.requestSuccessful,
        responseMessage: body.responseMessage,
        accountReference: body.responseBody?.accountReference,
        accountStatus: body.responseBody?.status,
        accounts: (body.responseBody?.accounts || []).map((a) => ({
          bankCode: a.bankCode,
          bankName: a.bankName,
          accountNumber: a.accountNumber,
          accountName: a.accountName,
        })),
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
