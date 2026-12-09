import dotenv from "dotenv";
dotenv.config();

import { pool, query } from "../config/database";
import { creditWallet, ensureUserWallets } from "../services/walletService";

type Intent = {
  reference: string;
  status: string;
  amount: string;
  currency: "NGN" | "USD";
  user_id: string;
};

(async () => {
  const ref = process.argv[2];
  const pending = await query<Intent>(
    `select reference, status, amount, currency, user_id
     from payment_intents
     where provider = 'paystack'
     ${ref ? "and reference = $1" : "and status = 'pending'"}
     order by created_at desc
     limit 20`,
    ref ? [ref] : []
  );

  console.log("Found intents:", pending);

  for (const intent of pending) {
    if (intent.status === "success") {
      console.log("skip already success", intent.reference);
      continue;
    }

    await ensureUserWallets(intent.user_id);
    const credit = await creditWallet({
      userId: intent.user_id,
      currency: intent.currency,
      amount: Number(intent.amount),
      reference: intent.reference,
      provider: "paystack",
      description: "Wallet topup via Paystack",
      metadata: { source: "manual_credit_script", gateway_response: "Local credit of pending test intent" },
    });

    await query(
      `update payment_intents
       set status = 'success',
           provider_reference = $2,
           credited_at = coalesce(credited_at, now()),
           updated_at = now(),
           metadata = metadata || $3::jsonb
       where reference = $1`,
      [
        intent.reference,
        intent.reference,
        JSON.stringify({ fulfilled_via: "manual_credit_script", paid_at: new Date().toISOString() }),
      ]
    );

    console.log("credited", intent.reference, Number(intent.amount), intent.currency, {
      available: credit.wallet.available,
      created: credit.created,
    });
  }

  await pool.end();
})().catch(async (error) => {
  console.error(error);
  await pool.end();
  process.exit(1);
});
