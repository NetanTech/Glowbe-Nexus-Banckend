import { query, queryOne } from "../config/database";
import {
  consumeBackupCode,
  decryptSecret,
  parseBackupRecords,
  verifyTotpCode,
  type BackupCodeRecord,
} from "../utils/totp";

type TwoFaUser = {
  user_id: string;
  totp_secret: string | null;
  totp_enabled: boolean;
  backup_code_hashes: unknown;
};

export async function assertSensitiveTwoFa(
  userId: string,
  rawCode: unknown
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  const user = await queryOne<TwoFaUser>(
    `select user_id, totp_secret, totp_enabled, backup_code_hashes
     from users where user_id = $1`,
    [userId]
  );

  if (!user?.totp_enabled || !user.totp_secret) return { ok: true };

  const code = typeof rawCode === "string" ? rawCode.trim().replace(/\s+/g, "") : "";
  if (!code) {
    return { ok: false, status: 400, message: "Enter your authenticator or backup code." };
  }

  try {
    const secret = decryptSecret(user.totp_secret);
    if (verifyTotpCode(secret, code)) return { ok: true };
  } catch {
    // Fall through to backup codes.
  }

  const records = parseBackupRecords(user.backup_code_hashes);
  const next = await consumeBackupCode(records, code);
  if (!next) {
    return { ok: false, status: 400, message: "That code is incorrect. Try again." };
  }

  await query(`update users set backup_code_hashes = $1::jsonb, updated_at = now() where user_id = $2`, [
    JSON.stringify(next as BackupCodeRecord[]),
    user.user_id,
  ]);
  return { ok: true };
}
