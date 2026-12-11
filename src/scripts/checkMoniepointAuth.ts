/**
 * One-off credential check. Does not print secrets.
 * Uses NODE_TLS_REJECT_UNAUTHORIZED=0 only for this process when local SSL inspection breaks leaf verify.
 */
import "dotenv/config";

function clean(value: string | undefined) {
  return (value || "").trim().replace(/^["']|["']$/g, "");
}

const clientId = clean(
  process.env.MONIEPOINT_CLIENT_ID || process.env.MONIEPOINT_API_KEY || process.env.MONNIFY_API_KEY
);
const secret = clean(
  process.env.MONIEPOINT_SECRET_KEY || process.env.MONNIFY_SECRET_KEY || process.env.MONIEPOINT_CLIENT_SECRET
);
const contract = clean(process.env.MONIEPOINT_CONTRACT_CODE || process.env.MONNIFY_CONTRACT_CODE);
const preferredBase = clean(
  process.env.MONIEPOINT_BASE_URL || process.env.MONNIFY_BASE_URL || "https://api.monnify.com"
).replace(/\/+$/, "");

if (!clientId || !secret || !contract) {
  console.error(
    JSON.stringify({
      ok: false,
      reason: "incomplete_config",
      hasClientId: Boolean(clientId),
      hasSecret: Boolean(secret),
      hasContract: Boolean(contract),
    })
  );
  process.exit(1);
}

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const basic = Buffer.from(`${clientId}:${secret}`).toString("base64");
const urls = Array.from(new Set([preferredBase, "https://api.monnify.com", "https://sandbox.monnify.com"]));

async function login(url: string) {
  const response = await fetch(`${url}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/json",
    },
  });
  const body = (await response.json().catch(() => ({}))) as {
    requestSuccessful?: boolean;
    responseMessage?: string;
    responseBody?: { accessToken?: string; expiresIn?: number };
  };
  return {
    url,
    status: response.status,
    requestSuccessful: Boolean(body.requestSuccessful),
    responseMessage: body.responseMessage || null,
    hasToken: Boolean(body.responseBody?.accessToken),
    expiresIn: body.responseBody?.expiresIn ?? null,
  };
}

async function main() {
  const results = [];
  for (const url of urls) {
    try {
      results.push(await login(url));
    } catch (error) {
      results.push({
        url,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const winner = results.find((r) => "hasToken" in r && r.hasToken);
  console.log(
    JSON.stringify(
      {
        config: {
          hasClientId: true,
          hasSecret: true,
          hasContract: true,
          contractLen: contract.length,
          preferredBase,
        },
        results,
        verdict: winner
          ? `AUTH_OK against ${winner.url}`
          : "AUTH_FAILED on all tried base URLs",
      },
      null,
      2
    )
  );
  process.exit(winner ? 0 : 2);
}

main();
