import crypto from "crypto";
import bcrypt from "bcryptjs";
import { generateSecret, generateURI, verifySync } from "otplib";
import QRCode from "qrcode";
import { getJwtSecret } from "../config/jwt";

const ISSUER = process.env.TOTP_ISSUER || "Glowbe Nexus";
const BACKUP_COUNT = 10;

function encKey() {
  return crypto.createHash("sha256").update(getJwtSecret()).digest();
}

/** Encrypt a TOTP secret at rest (AES-256-GCM). */
export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptSecret(payload: string): string {
  const [ivB64, tagB64, dataB64] = payload.split(".");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("Invalid encrypted secret");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    encKey(),
    Buffer.from(ivB64, "base64url")
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function createTotpSecret() {
  return generateSecret();
}

export async function buildTotpSetup(email: string, secret: string) {
  const otpauthUrl = generateURI({
    issuer: ISSUER,
    label: email,
    secret,
  });
  const qrDataUrl = await QRCode.toDataURL(otpauthUrl, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 200,
  });
  return { otpauthUrl, qrDataUrl, manualKey: secret };
}

export function verifyTotpCode(secret: string, token: string): boolean {
  const cleaned = token.replace(/\D/g, "");
  if (!/^\d{6}$/.test(cleaned)) return false;
  try {
    // otplib epochTolerance is in seconds (not steps). ±90s ≈ ±3 periods.
    const result = verifySync({ secret, token: cleaned, epochTolerance: 90 });
    return Boolean(result.valid);
  } catch {
    return false;
  }
}

function formatBackupCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += "-";
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

export type BackupCodeRecord = { hash: string; used: boolean };

function normalizeBackupInput(value: string) {
  return value.trim().toUpperCase().replace(/[\s-]/g, "");
}

export async function generateBackupCodes(): Promise<{
  codes: string[];
  records: BackupCodeRecord[];
}> {
  const codes: string[] = [];
  const records: BackupCodeRecord[] = [];
  for (let i = 0; i < BACKUP_COUNT; i++) {
    const code = formatBackupCode();
    codes.push(code);
    records.push({ hash: await bcrypt.hash(normalizeBackupInput(code), 10), used: false });
  }
  return { codes, records };
}

export function remainingBackupCodes(records: BackupCodeRecord[] | null | undefined) {
  if (!Array.isArray(records)) return 0;
  return records.filter((r) => r && !r.used).length;
}

/** Match a backup code. Returns updated records if consumed, else null. */
export async function consumeBackupCode(
  records: BackupCodeRecord[],
  submitted: string
): Promise<BackupCodeRecord[] | null> {
  const normalized = normalizeBackupInput(submitted);
  if (!normalized) return null;

  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (!row || row.used) continue;
    const ok = await bcrypt.compare(normalized, row.hash);
    if (ok) {
      const next = records.map((r, idx) => (idx === i ? { ...r, used: true } : r));
      return next;
    }
  }
  return null;
}

export function parseBackupRecords(raw: unknown): BackupCodeRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (r): r is BackupCodeRecord =>
      Boolean(r) && typeof (r as BackupCodeRecord).hash === "string"
  );
}
