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
const baseUrl = clean(process.env.MONIEPOINT_BASE_URL || process.env.MONNIFY_BASE_URL || "https://api.monnify.com").replace(
  /\/+$/,
  ""
);

console.log(
  JSON.stringify(
    {
      hasClientId: Boolean(clientId),
      clientIdPrefix: clientId.slice(0, 12),
      hasSecret: Boolean(secret),
      secretLen: secret.length,
      hasContract: Boolean(contract),
      contractLen: contract.length,
      baseUrl,
      mock: process.env.MONIEPOINT_MOCK || null,
    },
    null,
    2
  )
);

if (!clientId || !secret) {
  console.error("Missing client id or secret. Aborting auth check.");
  process.exit(1);
}

const basic = Buffer.from(`${clientId}:${secret}`).toString("base64");

async function tryLogin(url: string) {
  try {
    const response = await fetch(`${url}/api/v1/auth/login`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/json",
      },
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = { raw: text.slice(0, 160) };
    }
    const responseBody = (body.responseBody || {}) as Record<string, unknown>;
    console.log(
      JSON.stringify({
        url,
        status: response.status,
        requestSuccessful: Boolean(body.requestSuccessful),
        responseMessage: (body.responseMessage as string) || (body.message as string) || null,
        hasToken: Boolean(responseBody.accessToken),
      })
    );
    return Boolean(response.ok && body.requestSuccessful && responseBody.accessToken);
  } catch (error) {
    console.log(
      JSON.stringify({
        url,
        error: error instanceof Error ? error.message : String(error),
      })
    );
    return false;
  }
}

async function main() {
  const primaryOk = await tryLogin(baseUrl);
  if (!primaryOk) {
    const alt = baseUrl.includes("sandbox") ? "https://api.monnify.com" : "https://sandbox.monnify.com";
    console.log(`Primary login failed. Trying alternate base URL: ${alt}`);
    await tryLogin(alt);
  }

  if (!contract) {
    console.error("Contract code is still missing. Reserved accounts will not work.");
    process.exit(2);
  }

  console.log("Config check complete.");
}

main();
