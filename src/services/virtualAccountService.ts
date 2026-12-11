import crypto from "crypto";
import { queryOne } from "../config/database";
import { isMoniepointSandbox } from "../config/payments";
import { pickMoniepointAccount, reserveMoniepointAccount } from "./moniepointService";
import { ensureUserWallets } from "./walletService";

export type VirtualAccountRow = {
  virtual_account_id: string;
  user_id: string;
  provider: string;
  currency: string;
  account_reference: string;
  account_number: string;
  account_name: string;
  bank_name: string;
  bank_code: string | null;
  status: string;
};

const SELECT_FIELDS = `virtual_account_id, user_id, provider, currency, account_reference,
  account_number, account_name, bank_name, bank_code, status`;

export function serializeVirtualAccount(row: VirtualAccountRow) {
  return {
    provider: "moniepoint" as const,
    currency: "NGN" as const,
    bankName: row.bank_name,
    bankCode: row.bank_code,
    accountNumber: row.account_number,
    accountName: row.account_name,
    accountReference: row.account_reference,
    displayNumber: row.account_number.replace(/(\d{4})(?=\d)/g, "$1 ").trim(),
    status: row.status,
    sandbox: row.account_reference.startsWith("GNX-SBX-"),
  };
}

export async function getMoniepointAccount(userId: string) {
  return queryOne<VirtualAccountRow>(
    `select ${SELECT_FIELDS} from virtual_accounts
     where user_id = $1 and provider = 'moniepoint' and currency = 'NGN'`,
    [userId]
  );
}

function sandboxAccountNumber(userId: string) {
  const digits = BigInt(`0x${crypto.createHash("sha256").update(userId).digest("hex").slice(0, 12)}`)
    .toString()
    .padStart(8, "0")
    .slice(-8);
  return `60${digits}`;
}

/**
 * Get or create the user's dedicated Moniepoint NGN account (bank code 50515).
 * Monnify needs BVN or NIN on first reservation.
 */
export async function provisionMoniepointAccount(
  userId: string,
  identity: { bvn?: string; nin?: string }
) {
  await ensureUserWallets(userId);

  const existing = await getMoniepointAccount(userId);
  if (existing && existing.status === "active") {
    return { account: existing, created: false };
  }

  if (!identity.bvn && !identity.nin) {
    throw new Error("BVN or NIN is required to create your dedicated Moniepoint account.");
  }

  const user = await queryOne<{ user_id: string; name: string; email: string }>(
    `select user_id, name, email from users where user_id = $1`,
    [userId]
  );
  if (!user) throw new Error("User not found");

  const accountName = `Glowbe Nexus / ${user.name}`.slice(0, 100);
  let reference: string;
  let accountNumber: string;
  let bankName: string;
  let bankCode: string;
  let payload: Record<string, unknown>;

  if (isMoniepointSandbox()) {
    reference = `GNX-SBX-${user.user_id.replace(/-/g, "").slice(0, 20)}`;
    accountNumber = sandboxAccountNumber(user.user_id);
    bankName = "Moniepoint MFB";
    bankCode = "50515";
    payload = { sandbox: true, note: "Monnify keys not configured; local sandbox account" };
  } else {
    const reserved = await reserveMoniepointAccount({
      accountReference: `GNX-${user.user_id.replace(/-/g, "").slice(0, 24)}`,
      accountName,
      customerEmail: user.email,
      customerName: user.name,
      bvn: identity.bvn,
      nin: identity.nin,
    });
    const primary = pickMoniepointAccount(reserved.accounts);
    if (!primary) throw new Error("Could not reserve a Moniepoint account");
    reference = reserved.accountReference;
    accountNumber = primary.accountNumber;
    bankName = primary.bankName;
    bankCode = primary.bankCode || "50515";
    payload = reserved.raw;
  }

  const saved = await queryOne<VirtualAccountRow>(
    `insert into virtual_accounts (
       user_id, provider, currency, account_reference, account_number, account_name,
       bank_name, bank_code, status, provider_payload
     ) values ($1, 'moniepoint', 'NGN', $2, $3, $4, $5, $6, 'active', $7::jsonb)
     on conflict (user_id, provider, currency) do update set
       account_reference = excluded.account_reference,
       account_number = excluded.account_number,
       account_name = excluded.account_name,
       bank_name = excluded.bank_name,
       bank_code = excluded.bank_code,
       status = 'active',
       provider_payload = excluded.provider_payload,
       updated_at = now()
     returning ${SELECT_FIELDS}`,
    [user.user_id, reference, accountNumber, accountName, bankName, bankCode, JSON.stringify(payload)]
  );

  return { account: saved!, created: true };
}
