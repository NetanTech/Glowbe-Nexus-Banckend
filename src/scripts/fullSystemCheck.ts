/**
 * Full readiness check. Prints no secrets.
 */
import "dotenv/config";
import { paymentProvidersReady, payments } from "../config/payments";
import { isMoniepointSandbox } from "../config/payments";

function clean(value: string | undefined) {
  return (value || "").trim().replace(/^["']|["']$/g, "");
}

async function checkDb() {
  try {
    const { queryOne } = await import("../config/database");
    const row = await queryOne<{ ok: number }>("select 1 as ok");
    const investments = await queryOne<{ exists: boolean }>(
      `select exists (
         select 1 from information_schema.tables
         where table_schema = 'public' and table_name = 'investments'
       ) as exists`
    );
    const identityCols = await queryOne<{ count: string }>(
      `select count(*)::text as count from information_schema.columns
       where table_schema = 'public' and table_name = 'users'
         and column_name in ('identity_submitted_at','bvn_hash','date_of_birth')`
    );
    return {
      ok: row?.ok === 1,
      investmentsTable: Boolean(investments?.exists),
      identityColumns: Number(identityCols?.count || 0) >= 3,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function checkMoniepointAuth() {
  const apiKey = clean(process.env.MONIEPOINT_CLIENT_ID || process.env.MONIEPOINT_API_KEY);
  const secret = clean(process.env.MONIEPOINT_SECRET_KEY);
  const contract = clean(process.env.MONIEPOINT_CONTRACT_CODE);
  const baseUrl = clean(process.env.MONIEPOINT_BASE_URL || "https://sandbox.monnify.com").replace(/\/+$/, "");

  if (!apiKey || !secret || !contract) {
    return { ok: false, reason: "missing_credentials", hasApiKey: !!apiKey, hasSecret: !!secret, hasContract: !!contract };
  }

  if (["1", "true", "yes"].includes(String(process.env.MONIEPOINT_TLS_INSECURE || "").toLowerCase())) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }

  try {
    const basic = Buffer.from(`${apiKey}:${secret}`).toString("base64");
    const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json" },
    });
    const body = (await response.json()) as {
      requestSuccessful?: boolean;
      responseMessage?: string;
      responseBody?: { accessToken?: string };
    };
    return {
      ok: Boolean(response.ok && body.requestSuccessful && body.responseBody?.accessToken),
      status: response.status,
      baseUrl,
      responseMessage: body.responseMessage || null,
      sandboxMode: isMoniepointSandbox(),
      configured: paymentProvidersReady().moniepoint,
    };
  } catch (error) {
    return {
      ok: false,
      baseUrl,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function main() {
  const providers = paymentProvidersReady();
  const db = await checkDb();
  const moniepoint = await checkMoniepointAuth();

  const report = {
    timestamp: new Date().toISOString(),
    env: {
      nodeEnv: process.env.NODE_ENV || "development",
      hasJwt: Boolean(process.env.JWT_SECRET),
      frontendUrl: process.env.FRONTEND_URL || null,
    },
    providers: {
      paystack: providers.paystack,
      flutterwave: providers.flutterwave,
      moniepoint: providers.moniepoint,
      paystackMock: payments.paystack.mock,
      flutterwaveKeysPresent: Boolean(payments.flutterwave.publicKey && payments.flutterwave.secretKey),
      moniepointBase: payments.moniepoint.baseUrl,
    },
    database: db,
    moniepointAuth: moniepoint,
    routesExpected: [
      "POST /api/payments/paystack/initialize",
      "POST /api/payments/flutterwave/initialize",
      "POST /api/payments/moniepoint/account",
      "POST /api/users/me/identity",
      "POST /api/investments",
      "GET /api/investments",
    ],
  };

  console.log(JSON.stringify(report, null, 2));

  const hardFail =
    !db.ok ||
    ("investmentsTable" in db && !db.investmentsTable) ||
    ("identityColumns" in db && !db.identityColumns) ||
    !providers.paystack ||
    !providers.flutterwave ||
    !moniepoint.ok;

  process.exit(hardFail ? 2 : 0);
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exit(1);
});
