import express, { Response } from "express";
import { query, queryOne } from "../config/database";
import {
  authenticatePre2fa,
  authenticateToken,
  AuthRequest,
} from "../middleware/auth";
import { twoFaSetupLimiter, twoFaVerifyLimiter } from "../middleware/rateLimit";
import { notifyUser, safeNotify } from "../services/notificationService";
import { openSession } from "../services/sessionService";
import { PUBLIC_USER_FIELDS, type PublicUser } from "../types/user";
import {
  buildTotpSetup,
  consumeBackupCode,
  createTotpSecret,
  decryptSecret,
  encryptSecret,
  generateBackupCodes,
  parseBackupRecords,
  remainingBackupCodes,
  verifyTotpCode,
  type BackupCodeRecord,
} from "../utils/totp";

const router = express.Router();

type TwoFaUser = {
  user_id: string;
  email: string;
  totp_secret: string | null;
  totp_pending_secret: string | null;
  totp_enabled: boolean;
  totp_enabled_at: string | Date | null;
  backup_code_hashes: unknown;
  token_version: number | null;
};

function normalizeCode(raw: unknown) {
  if (typeof raw !== "string") return "";
  // TOTP is digits only; backup codes keep letters (handled by callers that accept either).
  return raw.trim().replace(/\s+/g, "");
}

async function loadTwoFaUser(userId: string) {
  return queryOne<TwoFaUser>(
    `select user_id, email, totp_secret, totp_pending_secret, totp_enabled,
            totp_enabled_at, backup_code_hashes, token_version
     from users where user_id = $1`,
    [userId]
  );
}

async function checkTotpOrBackup(
  user: TwoFaUser,
  code: string
): Promise<{ ok: true; backupRecords?: BackupCodeRecord[] } | { ok: false }> {
  if (!user.totp_secret) return { ok: false };

  try {
    const secret = decryptSecret(user.totp_secret);
    if (verifyTotpCode(secret, code)) return { ok: true };
  } catch {
    // fall through to backup codes
  }

  const records = parseBackupRecords(user.backup_code_hashes);
  const next = await consumeBackupCode(records, code);
  if (!next) return { ok: false };
  return { ok: true, backupRecords: next };
}

// ------------------------------------------------------------
// Status
// ------------------------------------------------------------
router.get("/status", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const user = await loadTwoFaUser(req.user!.id);
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    res.json({
      success: true,
      data: {
        enabled: Boolean(user.totp_enabled),
        enabledAt: user.totp_enabled_at,
        backupCodesRemaining: remainingBackupCodes(parseBackupRecords(user.backup_code_hashes)),
      },
    });
  } catch (error) {
    console.error("2FA status error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ------------------------------------------------------------
// Start setup (returns QR + manual key)
// ------------------------------------------------------------
router.post("/setup", authenticateToken, twoFaSetupLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const user = await loadTwoFaUser(req.user!.id);
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    if (user.totp_enabled) {
      res.status(400).json({
        success: false,
        message: "Two-factor authentication is already enabled. Reset it first.",
      });
      return;
    }

    // Reuse an in-progress secret so React Strict Mode / double mounts don't
    // rotate the key after the user already scanned the first QR.
    const forceNew = req.body?.rotate === true || req.query?.rotate === "1";
    let secret: string | null = null;

    if (!forceNew && user.totp_pending_secret) {
      try {
        secret = decryptSecret(user.totp_pending_secret);
      } catch {
        secret = null;
      }
    }

    if (!secret) {
      const nextSecret = createTotpSecret();
      const encrypted = encryptSecret(nextSecret);

      if (forceNew) {
        await query(
          `update users set totp_pending_secret = $1, updated_at = now() where user_id = $2`,
          [encrypted, user.user_id]
        );
        secret = nextSecret;
      } else {
        // Atomic: only the first concurrent setup wins; others reload the winner.
        const inserted = await query<{ user_id: string }>(
          `update users
           set totp_pending_secret = $1, updated_at = now()
           where user_id = $2 and totp_pending_secret is null
           returning user_id`,
          [encrypted, user.user_id]
        );
        if (inserted.length > 0) {
          secret = nextSecret;
        } else {
          const again = await loadTwoFaUser(user.user_id);
          if (!again?.totp_pending_secret) {
            res.status(500).json({ success: false, message: "Could not start 2FA setup" });
            return;
          }
          try {
            secret = decryptSecret(again.totp_pending_secret);
          } catch {
            res.status(500).json({ success: false, message: "Could not start 2FA setup" });
            return;
          }
        }
      }
    }

    const setup = await buildTotpSetup(user.email, secret);
    res.json({
      success: true,
      message: "Scan the QR code with your authenticator app, then confirm with a code.",
      data: setup,
    });
  } catch (error) {
    console.error("2FA setup error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ------------------------------------------------------------
// Confirm setup + issue backup codes (shown once)
// ------------------------------------------------------------
router.post("/confirm", authenticateToken, twoFaVerifyLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const code = normalizeCode(req.body?.code);
    if (!/^\d{6}$/.test(code)) {
      res.status(400).json({ success: false, message: "Enter the 6-digit code from your app." });
      return;
    }

    const user = await loadTwoFaUser(req.user!.id);
    if (!user?.totp_pending_secret) {
      res.status(400).json({ success: false, message: "Start 2FA setup first." });
      return;
    }

    let secret: string;
    try {
      secret = decryptSecret(user.totp_pending_secret);
    } catch {
      res.status(400).json({ success: false, message: "Setup expired. Start again." });
      return;
    }

    if (!verifyTotpCode(secret, code)) {
      res.status(400).json({ success: false, message: "That code is incorrect. Try again." });
      return;
    }

    const { codes, records } = await generateBackupCodes();

    await query(
      `update users
       set totp_secret = $1,
           totp_pending_secret = null,
           totp_enabled = true,
           totp_enabled_at = now(),
           backup_code_hashes = $2::jsonb,
           updated_at = now()
       where user_id = $3`,
      [encryptSecret(secret), JSON.stringify(records), user.user_id]
    );

    safeNotify(
      notifyUser({
        userId: req.user!.id,
        kind: "sensitive",
        category: "Security",
        icon: "monitor",
        title: "Two-factor authentication is on",
        body: "Your account now asks for an authenticator code at sign-in.",
        href: "/settings",
      })
    );

    res.json({
      success: true,
      message: "Two-factor authentication is on. Save your backup codes now.",
      data: {
        enabled: true,
        backupCodes: codes,
        backupCodesRemaining: codes.length,
      },
    });
  } catch (error) {
    console.error("2FA confirm error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ------------------------------------------------------------
// Verify for sensitive actions (withdrawals, payouts)
// ------------------------------------------------------------
router.post("/verify", authenticateToken, twoFaVerifyLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const code = normalizeCode(req.body?.code);
    if (!code) {
      res.status(400).json({ success: false, message: "Enter your authenticator or backup code." });
      return;
    }

    const user = await loadTwoFaUser(req.user!.id);
    if (!user?.totp_enabled || !user.totp_secret) {
      res.status(400).json({
        success: false,
        message: "Turn on two-factor authentication in Settings first.",
      });
      return;
    }

    const result = await checkTotpOrBackup(user, code);
    if (!result.ok) {
      res.status(400).json({ success: false, message: "That code is incorrect. Try again." });
      return;
    }

    if (result.backupRecords) {
      await query(
        `update users set backup_code_hashes = $1::jsonb, updated_at = now() where user_id = $2`,
        [JSON.stringify(result.backupRecords), user.user_id]
      );
    }

    res.json({
      success: true,
      message: "Verified",
      data: {
        verified: true,
        backupCodesRemaining: remainingBackupCodes(
          result.backupRecords ?? parseBackupRecords(user.backup_code_hashes)
        ),
      },
    });
  } catch (error) {
    console.error("2FA verify error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ------------------------------------------------------------
// Disable (requires current code)
// ------------------------------------------------------------
router.post("/disable", authenticateToken, twoFaVerifyLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const code = normalizeCode(req.body?.code);
    if (!code) {
      res.status(400).json({ success: false, message: "Enter your authenticator or backup code." });
      return;
    }

    const user = await loadTwoFaUser(req.user!.id);
    if (!user?.totp_enabled) {
      res.status(400).json({ success: false, message: "Two-factor authentication is already off." });
      return;
    }

    const result = await checkTotpOrBackup(user, code);
    if (!result.ok) {
      res.status(400).json({ success: false, message: "That code is incorrect. Try again." });
      return;
    }

    await query(
      `update users
       set totp_secret = null,
           totp_pending_secret = null,
           totp_enabled = false,
           totp_enabled_at = null,
           backup_code_hashes = '[]'::jsonb,
           updated_at = now()
       where user_id = $1`,
      [user.user_id]
    );

    safeNotify(
      notifyUser({
        userId: user.user_id,
        kind: "sensitive",
        category: "Security",
        icon: "monitor",
        title: "Two-factor authentication was turned off",
        body: "Sign-in no longer asks for an authenticator code. Turn it back on if this was not you.",
        href: "/settings",
      })
    );

    res.json({ success: true, message: "Two-factor authentication has been turned off." });
  } catch (error) {
    console.error("2FA disable error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ------------------------------------------------------------
// Regenerate backup codes (invalidates old ones)
// ------------------------------------------------------------
router.post(
  "/backup-codes/regenerate",
  authenticateToken,
  twoFaVerifyLimiter,
  async (req: AuthRequest, res: Response) => {
  try {
    const code = normalizeCode(req.body?.code);
    if (!code) {
      res.status(400).json({ success: false, message: "Enter your authenticator code to continue." });
      return;
    }

    const user = await loadTwoFaUser(req.user!.id);
    if (!user?.totp_enabled || !user.totp_secret) {
      res.status(400).json({ success: false, message: "Turn on two-factor authentication first." });
      return;
    }

    let secret: string;
    try {
      secret = decryptSecret(user.totp_secret);
    } catch {
      res.status(400).json({ success: false, message: "Could not verify. Try again." });
      return;
    }

    if (!verifyTotpCode(secret, code)) {
      res.status(400).json({ success: false, message: "That code is incorrect. Try again." });
      return;
    }

    const { codes, records } = await generateBackupCodes();
    await query(
      `update users set backup_code_hashes = $1::jsonb, updated_at = now() where user_id = $2`,
      [JSON.stringify(records), user.user_id]
    );

    res.json({
      success: true,
      message: "New backup codes generated. Old codes no longer work.",
      data: {
        backupCodes: codes,
        backupCodesRemaining: codes.length,
      },
    });
  } catch (error) {
    console.error("2FA backup regenerate error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
  }
);

// ------------------------------------------------------------
// Complete login after password (pre2fa token)
// ------------------------------------------------------------
router.post("/verify-login", authenticatePre2fa, twoFaVerifyLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const code = normalizeCode(req.body?.code);
    if (!code) {
      res.status(400).json({ success: false, message: "Enter your authenticator or backup code." });
      return;
    }

    const user = await loadTwoFaUser(req.user!.id);
    if (!user?.totp_enabled || !user.totp_secret) {
      res.status(400).json({ success: false, message: "Two-factor authentication is not enabled." });
      return;
    }

    const result = await checkTotpOrBackup(user, code);
    if (!result.ok) {
      res.status(400).json({ success: false, message: "That code is incorrect. Try again." });
      return;
    }

    if (result.backupRecords) {
      await query(
        `update users set backup_code_hashes = $1::jsonb, updated_at = now() where user_id = $2`,
        [JSON.stringify(result.backupRecords), user.user_id]
      );
    }

    const publicUser = await queryOne<PublicUser>(
      `select ${PUBLIC_USER_FIELDS} from users where user_id = $1`,
      [user.user_id]
    );

    const tokenVersion = user.token_version || 0;
    const tokens = await openSession({
      req,
      userId: user.user_id,
      email: user.email,
      tokenVersion,
    });

    res.json({
      success: true,
      message: "Logged in successfully",
      data: {
        user: publicUser,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      },
    });
  } catch (error) {
    console.error("2FA verify-login error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
