/**
 * Diagnose Moniepoint/Monnify auth failures without printing secrets.
 */
import "dotenv/config";

function clean(value: string | undefined) {
  return (value || "").trim().replace(/^["']|["']$/g, "");
}

function mask(value: string) {
  if (!value) return null;
  if (value.length <= 8) return `${value.slice(0, 1)}***${value.slice(-1)}`;
  return `${value.slice(0, 4)}...${value.slice(-4)} (len=${value.length})`;
}

const id = clean(process.env.MONIEPOINT_CLIENT_ID || process.env.MONIEPOINT_API_KEY || process.env.MONNIFY_API_KEY);
const secret = clean(
  process.env.MONIEPOINT_SECRET_KEY || process.env.MONNIFY_SECRET_KEY || process.env.MONIEPOINT_CLIENT_SECRET
);
const contract = clean(process.env.MONIEPOINT_CONTRACT_CODE || process.env.MONNIFY_CONTRACT_CODE);
const base = clean(process.env.MONIEPOINT_BASE_URL || process.env.MONNIFY_BASE_URL || "https://api.monnify.com").replace(
  /\/+$/,
  ""
);

const shape = {
  clientId: {
    present: Boolean(id),
    mask: mask(id),
    startsWithApiClient: id.startsWith("api-client-"),
    looksLikeMonnifyMk: /^MK_(TEST|PROD)_/i.test(id),
    hasWhitespace: /\s/.test(id),
  },
  secret: {
    present: Boolean(secret),
    length: secret.length,
    hasWhitespace: /\s/.test(secret),
    hasSpecialChars: /[&+@!]/.test(secret),
    looksLikeMonnifyMk: /^MK_(TEST|PROD)_/i.test(secret),
    looksLikeMptp: secret.startsWith("mptp_"),
  },
  contract: {
    present: Boolean(contract),
    mask: mask(contract),
    digitsOnly: /^\d+$/.test(contract),
    length: contract.length,
  },
  baseUrl: base,
  mock: process.env.MONIEPOINT_MOCK || null,
};

console.log("=== Credential shape (no secrets) ===");
console.log(JSON.stringify(shape, null, 2));

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

type Attempt = {
  label: string;
  username: string;
  password: string;
  url: string;
};

const urls = Array.from(new Set([base, "https://api.monnify.com", "https://sandbox.monnify.com"]));

const attempts: Attempt[] = [];
for (const url of urls) {
  // Normal: clientId as username, secret as password
  attempts.push({ label: "clientId:secret", username: id, password: secret, url });
  // Swapped: in case labels were reversed when copied
  attempts.push({ label: "secret:clientId (swapped)", username: secret, password: id, url });
}

async function tryLogin(attempt: Attempt) {
  const basic = Buffer.from(`${attempt.username}:${attempt.password}`).toString("base64");
  try {
    const response = await fetch(`${attempt.url}/api/v1/auth/login`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/json",
      },
    });
    const body = (await response.json().catch(() => ({}))) as {
      requestSuccessful?: boolean;
      responseMessage?: string;
      responseBody?: { accessToken?: string };
    };
    return {
      label: attempt.label,
      url: attempt.url,
      status: response.status,
      requestSuccessful: Boolean(body.requestSuccessful),
      responseMessage: body.responseMessage || null,
      hasToken: Boolean(body.responseBody?.accessToken),
    };
  } catch (error) {
    return {
      label: attempt.label,
      url: attempt.url,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function main() {
  console.log("\n=== Auth attempts ===");
  const results = [];
  for (const attempt of attempts) {
    const result = await tryLogin(attempt);
    results.push(result);
    console.log(JSON.stringify(result));
    if ("hasToken" in result && result.hasToken) {
      console.log("\nSUCCESS with:", result.label, "on", result.url);
      process.exit(0);
    }
  }

  console.log("\n=== Likely causes ===");
  const causes: string[] = [];

  if (!id.startsWith("api-client-") && !/^MK_(TEST|PROD)_/i.test(id)) {
    causes.push("Client ID format is unusual for Monnify (expected api-client-... or MK_TEST_/MK_PROD_).");
  }
  if (/^MK_(TEST|PROD)_/i.test(id) !== /^MK_(TEST|PROD)_/i.test(secret) && /^MK_/i.test(id + secret)) {
    causes.push("API key / secret look like mixed Monnify key styles.");
  }
  if (secret.length < 16) {
    causes.push("Secret looks short for a Monnify client secret.");
  }
  if (!contract || !/^\d+$/.test(contract)) {
    causes.push("Contract code should usually be numeric from Monnify dashboard.");
  }
  causes.push(
    "Monnify returned 401 earlier: credentials are rejected for both live and sandbox, so the pair itself is wrong or belongs to a different Moniepoint product (POS/business), not Monnify collections."
  );
  causes.push(
    "Without dashboard access, the only fix is getting a valid Monnify API Key + Secret Key (+ matching environment URL) from whoever owns the Monnify account."
  );

  for (const cause of causes) console.log("-", cause);

  const any401 = results.some((r) => "status" in r && r.status === 401);
  console.log(
    JSON.stringify({
      verdict: any401
        ? "CREDENTIALS_REJECTED"
        : "NO_SUCCESS",
      nextStep: "Ask Monnify account owner for API Key, Secret Key, Contract Code, and whether Test or Live.",
    })
  );
  process.exit(2);
}

main();
