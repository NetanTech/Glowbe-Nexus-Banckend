import { pool, query, queryOne } from "../config/database";

export type WalletCurrency = "NGN" | "USD";

export type WalletRow = {
  wallet_id: string;
  user_id: string;
  currency: WalletCurrency;
  available: string;
  locked: string;
  pending: string;
  created_at: string;
  updated_at: string;
};

export type LedgerEntry = {
  entry_id: string;
  wallet_id: string;
  user_id: string;
  currency: WalletCurrency;
  entry_type: string;
  amount: string;
  balance_available_after: string;
  balance_locked_after: string;
  balance_pending_after: string;
  reference: string;
  provider: string | null;
  description: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
};

function toMoney(value: string | number) {
  return Number(value);
}

/** Ensure both NGN and USD wallets exist for a user (idempotent). */
export async function ensureUserWallets(userId: string): Promise<WalletRow[]> {
  await query(
    `insert into wallets (user_id, currency)
     values ($1, 'NGN'), ($1, 'USD')
     on conflict (user_id, currency) do nothing`,
    [userId]
  );
  return getUserWallets(userId);
}

export async function getUserWallets(userId: string): Promise<WalletRow[]> {
  return query<WalletRow>(
    `select wallet_id, user_id, currency, available, locked, pending, created_at, updated_at
     from wallets
     where user_id = $1
     order by case currency when 'NGN' then 0 else 1 end`,
    [userId]
  );
}

export async function getWallet(userId: string, currency: WalletCurrency) {
  return queryOne<WalletRow>(
    `select wallet_id, user_id, currency, available, locked, pending, created_at, updated_at
     from wallets where user_id = $1 and currency = $2`,
    [userId, currency]
  );
}

/**
 * Credit available balance after a verified payment webhook.
 * Idempotent on (reference, entry_type='credit').
 */
export async function creditWallet(params: {
  userId: string;
  currency: WalletCurrency;
  amount: number;
  reference: string;
  provider?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}): Promise<{ wallet: WalletRow; created: boolean }> {
  const amount = Number(params.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Credit amount must be greater than zero");
  }

  const client = await pool.connect();
  try {
    await client.query("begin");

    await client.query(
      `insert into wallets (user_id, currency)
       values ($1, $2)
       on conflict (user_id, currency) do nothing`,
      [params.userId, params.currency]
    );

    const existing = await client.query<{ entry_id: string }>(
      `select entry_id from wallet_ledger
       where reference = $1 and entry_type = 'credit'
       limit 1`,
      [params.reference]
    );
    if (existing.rows[0]) {
      const wallet = await client.query<WalletRow>(
        `select wallet_id, user_id, currency, available, locked, pending, created_at, updated_at
         from wallets where user_id = $1 and currency = $2 for update`,
        [params.userId, params.currency]
      );
      await client.query("commit");
      return { wallet: wallet.rows[0]!, created: false };
    }

    const locked = await client.query<WalletRow>(
      `select wallet_id, user_id, currency, available, locked, pending, created_at, updated_at
       from wallets where user_id = $1 and currency = $2 for update`,
      [params.userId, params.currency]
    );
    const wallet = locked.rows[0];
    if (!wallet) throw new Error("Wallet not found");

    const nextAvailable = toMoney(wallet.available) + amount;
    const updated = await client.query<WalletRow>(
      `update wallets
       set available = $1, updated_at = now()
       where wallet_id = $2
       returning wallet_id, user_id, currency, available, locked, pending, created_at, updated_at`,
      [nextAvailable, wallet.wallet_id]
    );
    const next = updated.rows[0]!;

    await client.query(
      `insert into wallet_ledger (
         wallet_id, user_id, currency, entry_type, amount,
         balance_available_after, balance_locked_after, balance_pending_after,
         reference, provider, description, metadata
       ) values ($1,$2,$3,'credit',$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
      [
        next.wallet_id,
        params.userId,
        params.currency,
        amount,
        next.available,
        next.locked,
        next.pending,
        params.reference,
        params.provider || null,
        params.description || "Wallet funding",
        JSON.stringify(params.metadata || {}),
      ]
    );

    await client.query("commit");
    return { wallet: next, created: true };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Debit available balance (course purchase, mentorship, etc.).
 * Idempotent on (reference, entry_type='debit').
 */
export async function debitWallet(params: {
  userId: string;
  currency: WalletCurrency;
  amount: number;
  reference: string;
  provider?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}): Promise<{ wallet: WalletRow; created: boolean }> {
  const amount = Number(params.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Debit amount must be greater than zero");
  }

  const client = await pool.connect();
  try {
    await client.query("begin");

    await client.query(
      `insert into wallets (user_id, currency)
       values ($1, $2)
       on conflict (user_id, currency) do nothing`,
      [params.userId, params.currency]
    );

    const existing = await client.query<{ entry_id: string }>(
      `select entry_id from wallet_ledger
       where reference = $1 and entry_type = 'debit'
       limit 1`,
      [params.reference]
    );
    if (existing.rows[0]) {
      const wallet = await client.query<WalletRow>(
        `select wallet_id, user_id, currency, available, locked, pending, created_at, updated_at
         from wallets where user_id = $1 and currency = $2 for update`,
        [params.userId, params.currency]
      );
      await client.query("commit");
      return { wallet: wallet.rows[0]!, created: false };
    }

    const locked = await client.query<WalletRow>(
      `select wallet_id, user_id, currency, available, locked, pending, created_at, updated_at
       from wallets where user_id = $1 and currency = $2 for update`,
      [params.userId, params.currency]
    );
    const wallet = locked.rows[0];
    if (!wallet) throw new Error("Wallet not found");

    const available = toMoney(wallet.available);
    if (available < amount) {
      throw new Error("Insufficient wallet balance");
    }

    const nextAvailable = available - amount;
    const updated = await client.query<WalletRow>(
      `update wallets
       set available = $1, updated_at = now()
       where wallet_id = $2
       returning wallet_id, user_id, currency, available, locked, pending, created_at, updated_at`,
      [nextAvailable, wallet.wallet_id]
    );
    const next = updated.rows[0]!;

    await client.query(
      `insert into wallet_ledger (
         wallet_id, user_id, currency, entry_type, amount,
         balance_available_after, balance_locked_after, balance_pending_after,
         reference, provider, description, metadata
       ) values ($1,$2,$3,'debit',$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
      [
        next.wallet_id,
        params.userId,
        params.currency,
        amount,
        next.available,
        next.locked,
        next.pending,
        params.reference,
        params.provider || null,
        params.description || "Wallet debit",
        JSON.stringify(params.metadata || {}),
      ]
    );

    await client.query("commit");
    return { wallet: next, created: true };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Move available → locked (investments). Idempotent on (reference, entry_type='lock').
 */
export async function lockWallet(params: {
  userId: string;
  currency: WalletCurrency;
  amount: number;
  reference: string;
  provider?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}): Promise<{ wallet: WalletRow; created: boolean }> {
  const amount = Number(params.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Lock amount must be greater than zero");
  }

  const client = await pool.connect();
  try {
    await client.query("begin");

    await client.query(
      `insert into wallets (user_id, currency)
       values ($1, $2)
       on conflict (user_id, currency) do nothing`,
      [params.userId, params.currency]
    );

    const existing = await client.query<{ entry_id: string }>(
      `select entry_id from wallet_ledger
       where reference = $1 and entry_type = 'lock'
       limit 1`,
      [params.reference]
    );
    if (existing.rows[0]) {
      const wallet = await client.query<WalletRow>(
        `select wallet_id, user_id, currency, available, locked, pending, created_at, updated_at
         from wallets where user_id = $1 and currency = $2 for update`,
        [params.userId, params.currency]
      );
      await client.query("commit");
      return { wallet: wallet.rows[0]!, created: false };
    }

    const lockedRow = await client.query<WalletRow>(
      `select wallet_id, user_id, currency, available, locked, pending, created_at, updated_at
       from wallets where user_id = $1 and currency = $2 for update`,
      [params.userId, params.currency]
    );
    const wallet = lockedRow.rows[0];
    if (!wallet) throw new Error("Wallet not found");

    const available = toMoney(wallet.available);
    if (available < amount) {
      throw new Error("Insufficient wallet balance");
    }

    const nextAvailable = available - amount;
    const nextLocked = toMoney(wallet.locked) + amount;
    const updated = await client.query<WalletRow>(
      `update wallets
       set available = $1, locked = $2, updated_at = now()
       where wallet_id = $3
       returning wallet_id, user_id, currency, available, locked, pending, created_at, updated_at`,
      [nextAvailable, nextLocked, wallet.wallet_id]
    );
    const next = updated.rows[0]!;

    await client.query(
      `insert into wallet_ledger (
         wallet_id, user_id, currency, entry_type, amount,
         balance_available_after, balance_locked_after, balance_pending_after,
         reference, provider, description, metadata
       ) values ($1,$2,$3,'lock',$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
      [
        next.wallet_id,
        params.userId,
        params.currency,
        amount,
        next.available,
        next.locked,
        next.pending,
        params.reference,
        params.provider || "investment",
        params.description || "Funds locked for investment",
        JSON.stringify(params.metadata || {}),
      ]
    );

    await client.query("commit");
    return { wallet: next, created: true };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export async function listLedger(userId: string, limit = 50) {
  return query<LedgerEntry>(
    `select entry_id, wallet_id, user_id, currency, entry_type, amount,
            balance_available_after, balance_locked_after, balance_pending_after,
            reference, provider, description, metadata, created_at
     from wallet_ledger
     where user_id = $1
     order by created_at desc
     limit $2`,
    [userId, Math.min(Math.max(limit, 1), 100)]
  );
}

export function serializeWallet(row: WalletRow) {
  return {
    walletId: row.wallet_id,
    currency: row.currency,
    available: toMoney(row.available),
    locked: toMoney(row.locked),
    pending: toMoney(row.pending),
    updatedAt: row.updated_at,
  };
}
