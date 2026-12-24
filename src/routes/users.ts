import crypto from "crypto";
import express, { NextFunction, Response } from "express";
import multer from "multer";
import { authStrictLimiter } from "../middleware/rateLimit";
import type { UploadApiResponse } from "cloudinary";
import { query, queryOne } from "../config/database";
import { emailService } from "../services/emailService";
import { revokeAllSessions } from "../services/sessionService";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { avatarFolder, getCloudinary, isCloudinaryConfigured } from "../config/cloudinary";
import { notifyAdmins, notifyUser, safeNotify } from "../services/notificationService";
import { PUBLIC_USER_FIELDS, type PublicUser } from "../types/user";

const router = express.Router();

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const AVATAR_TYPES = ["image/jpeg", "image/png", "image/webp"];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AVATAR_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (AVATAR_TYPES.includes(file.mimetype)) cb(null, true);
    else cb(new Error("UNSUPPORTED_TYPE"));
  },
});

function receiveAvatar(req: AuthRequest, res: Response, next: NextFunction) {
  upload.single("avatar")(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({ success: false, message: "Photo must be 5 MB or smaller" });
      return;
    }
    if (err instanceof Error && err.message === "UNSUPPORTED_TYPE") {
      res.status(400).json({ success: false, message: "Use a JPG, PNG or WebP image" });
      return;
    }
    next(err);
  });
}

function avatarPublicId(userId: string) {
  return `${avatarFolder()}/${userId}`;
}

// ============================================================
// UPLOAD AVATAR
// ============================================================
router.post("/me/avatar", authenticateToken, receiveAvatar, async (req: AuthRequest, res: Response) => {
  try {
    if (!isCloudinaryConfigured()) {
      res.status(503).json({ success: false, message: "Photo uploads are not available right now" });
      return;
    }

    const file = (req as AuthRequest & { file?: Express.Multer.File }).file;
    if (!file) {
      res.status(400).json({ success: false, message: "Choose a photo to upload" });
      return;
    }

    const userId = req.user!.id;
    const folder = avatarFolder();
    const result = await new Promise<UploadApiResponse>((resolve, reject) => {
      const stream = getCloudinary().uploader.upload_stream(
        {
          folder,
          public_id: userId,
          overwrite: true,
          invalidate: true,
          resource_type: "image",
          allowed_formats: ["jpg", "jpeg", "png", "webp"],
          transformation: [{ width: 400, height: 400, crop: "fill", gravity: "face" }],
        },
        (error, uploaded) => (error || !uploaded ? reject(error) : resolve(uploaded))
      );
      stream.end(file.buffer);
    });

    const user = await queryOne<PublicUser>(
      `update users set profile_picture = $1, updated_at = now()
       where user_id = $2
       returning ${PUBLIC_USER_FIELDS}`,
      [result.secure_url, userId]
    );

    res.json({ success: true, message: "Profile photo updated", data: { user } });
  } catch (error) {
    console.error("Avatar upload error:", error);
    res.status(500).json({ success: false, message: "Could not upload your photo. Try again." });
  }
});

// ============================================================
// REMOVE AVATAR
// ============================================================
router.delete("/me/avatar", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;

    if (isCloudinaryConfigured()) {
      await getCloudinary()
        .uploader.destroy(avatarPublicId(userId), { invalidate: true, resource_type: "image" })
        .catch((error: unknown) => console.error("Avatar destroy error:", error));
    }

    const user = await queryOne<PublicUser>(
      `update users set profile_picture = null, updated_at = now()
       where user_id = $1
       returning ${PUBLIC_USER_FIELDS}`,
      [userId]
    );

    res.json({ success: true, message: "Profile photo removed", data: { user } });
  } catch (error) {
    console.error("Avatar remove error:", error);
    res.status(500).json({ success: false, message: "Could not remove your photo. Try again." });
  }
});

// ============================================================
// IDENTITY (BVN + DOB) -> DEDICATED MONIEPOINT NGN ACCOUNT
// ============================================================
function parseDateOfBirth(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
    return null;
  }
  return date;
}

function ageOn(dob: Date, today = new Date()) {
  let age = today.getUTCFullYear() - dob.getUTCFullYear();
  const beforeBirthday =
    today.getUTCMonth() < dob.getUTCMonth() ||
    (today.getUTCMonth() === dob.getUTCMonth() && today.getUTCDate() < dob.getUTCDate());
  if (beforeBirthday) age -= 1;
  return age;
}

router.put("/me/display-currency", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const currency = String(req.body?.currency || "").trim().toUpperCase();
    if (currency !== "NGN" && currency !== "USD") {
      res.status(400).json({ success: false, message: "Display currency must be NGN or USD." });
      return;
    }

    const user = await queryOne<PublicUser>(
      `update users
       set display_currency = $1, updated_at = now()
       where user_id = $2
       returning ${PUBLIC_USER_FIELDS}`,
      [currency, req.user!.id]
    );

    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    res.json({
      success: true,
      message: "Display currency saved",
      data: { user },
    });
  } catch (error) {
    console.error("Display currency error:", error);
    res.status(500).json({ success: false, message: "Could not save display currency" });
  }
});

function formatMoney(amount: number, currency: string) {
  const value = amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency === "USD" ? `$${value}` : `₦${value}`;
}

router.get("/me/security", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const row = await queryOne<{ password: string | null; password_changed_at: string | null }>(
      `select password, password_changed_at from users where user_id = $1`,
      [req.user!.id]
    );
    if (!row) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }
    res.json({
      success: true,
      data: {
        hasPassword: typeof row.password === "string" && row.password.trim().length > 0,
        passwordChangedAt: row.password_changed_at,
      },
    });
  } catch (error) {
    console.error("Security profile error:", error);
    res.status(500).json({ success: false, message: "Could not load security details" });
  }
});

router.get("/me/export", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const [profile, wallets, ledger, investments, purchases, subscriptions, payouts, sessions, notifications] =
      await Promise.all([
        queryOne(`select ${PUBLIC_USER_FIELDS} from users where user_id = $1`, [userId]),
        query(
          `select currency, available, locked, pending, created_at, updated_at from wallets where user_id = $1 order by currency`,
          [userId]
        ),
        query(
          `select currency, entry_type, amount, reference, provider, description, created_at
           from wallet_ledger where user_id = $1 order by created_at desc limit 500`,
          [userId]
        ),
        query(
          `select reference, portfolio_name, currency, principal, rate, tenure_years, projected_maturity,
                  status, starts_at, matures_at, created_at
           from investments where user_id = $1 order by created_at desc`,
          [userId]
        ),
        query(
          `select category, title, currency, amount, status, reference, plan, paid_with, access_starts_at, access_ends_at, created_at
           from purchases where user_id = $1 order by created_at desc`,
          [userId]
        ),
        query(
          `select tier_id, status, amount, currency, reference, current_period_start, current_period_end,
                  cancel_at_period_end, member_since
           from subscriptions where user_id = $1 order by created_at desc`,
          [userId]
        ),
        query(
          `select currency, kind, bank_name, account_type, account_name, account_last4, is_default, created_at
           from payout_accounts where user_id = $1 order by created_at desc`,
          [userId]
        ),
        query(
          `select user_agent, ip, created_at, last_seen_at, revoked_at
           from user_sessions where user_id = $1 order by created_at desc limit 50`,
          [userId]
        ),
        query(
          `select kind, category, title, body, created_at, read_at
           from notifications where recipient_id = $1 and audience = 'user'
           order by created_at desc limit 200`,
          [userId]
        ),
      ]);

    if (!profile) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    const exportedAt = new Date().toISOString();
    const payload = {
      exportedAt,
      profile,
      wallets,
      ledger,
      investments,
      purchases,
      subscriptions,
      payoutAccounts: payouts,
      sessions,
      notifications,
    };

    const email = req.user!.email;
    emailService
      .sendMail(
        email,
        "Your Glowbe Nexus data export",
        `<p>Your Glowbe Nexus data export is ready. A copy was downloaded in the app on ${exportedAt}.</p>`,
        `Your Glowbe Nexus data export is ready. A copy was downloaded in the app on ${exportedAt}.`,
        "data-export"
      )
      .catch((error) => console.error("Data export email failed:", error));

    safeNotify(
      notifyUser({
        userId,
        kind: "sensitive",
        category: "Security",
        icon: "monitor",
        title: "Data export ready",
        body: "Your account data export was downloaded.",
        href: "/settings?tab=profile",
        skipEmail: true,
      })
    );

    res.json({ success: true, message: "Export ready", data: payload });
  } catch (error) {
    console.error("Data export error:", error);
    res.status(500).json({ success: false, message: "Could not export your data right now." });
  }
});

router.get("/me/deletion-check", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const [wallets, investments, subscriptions] = await Promise.all([
      query<{ currency: string; available: string; locked: string; pending: string }>(
        `select currency, available, locked, pending from wallets where user_id = $1`,
        [userId]
      ),
      query<{ count: string }>(
        `select count(*)::text as count from investments where user_id = $1 and status in ('active', 'notice')`,
        [userId]
      ),
      query<{ tier_id: string; status: string }>(
        `select tier_id, status from subscriptions where user_id = $1 and status = 'active'`,
        [userId]
      ),
    ]);

    const blockers: { icon: string; title: string; detail: string; action: string; href: string }[] = [];
    const held = wallets
      .map((wallet) => ({
        currency: wallet.currency,
        total: Number(wallet.available) + Number(wallet.locked) + Number(wallet.pending),
      }))
      .filter((wallet) => wallet.total > 0);

    if (held.length) {
      blockers.push({
        icon: "wallet",
        title: "Withdraw your wallet balances",
        detail: held.map((wallet) => `${formatMoney(wallet.total, wallet.currency)} in ${wallet.currency}`).join(" and "),
        action: "Withdraw",
        href: "/wallet",
      });
    }

    const activeInvestments = Number(investments[0]?.count || 0);
    if (activeInvestments > 0) {
      blockers.push({
        icon: "layers",
        title: `${activeInvestments} active investment${activeInvestments === 1 ? "" : "s"}`,
        detail: "They must mature or complete an early-exit notice",
        action: "View",
        href: "/investments",
      });
    }

    if (subscriptions.length) {
      blockers.push({
        icon: "people",
        title: "Active mentorship subscription",
        detail: "Cancel it so you're not charged again",
        action: "Cancel",
        href: "/purchases",
      });
    }

    res.json({ success: true, data: { blockers, canDelete: blockers.length === 0 } });
  } catch (error) {
    console.error("Deletion check error:", error);
    res.status(500).json({ success: false, message: "Could not check your account right now." });
  }
});

router.post("/me/deletion", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const [wallets, investments, subscriptions] = await Promise.all([
      query<{ available: string; locked: string; pending: string }>(
        `select available, locked, pending from wallets where user_id = $1`,
        [userId]
      ),
      queryOne<{ count: string }>(
        `select count(*)::text as count from investments where user_id = $1 and status in ('active', 'notice')`,
        [userId]
      ),
      queryOne<{ count: string }>(
        `select count(*)::text as count from subscriptions where user_id = $1 and status = 'active'`,
        [userId]
      ),
    ]);

    const held = wallets.some(
      (wallet) => Number(wallet.available) + Number(wallet.locked) + Number(wallet.pending) > 0
    );
    if (held || Number(investments?.count || 0) > 0 || Number(subscriptions?.count || 0) > 0) {
      res.status(400).json({
        success: false,
        message: "Clear wallet balances, investments, and subscriptions before deleting this account.",
      });
      return;
    }

    const user = await queryOne<{ email: string; token_version: number | null }>(
      `select email, token_version from users where user_id = $1`,
      [userId]
    );
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    await query(
      `update users
       set account_status = 'suspended',
           deleted_at = now(),
           token_version = coalesce(token_version, 0) + 1,
           updated_at = now()
       where user_id = $1`,
      [userId]
    );
    await revokeAllSessions(userId);

    emailService
      .sendMail(
        user.email,
        "Your Glowbe Nexus account is closed",
        "<p>Your Glowbe Nexus account has been closed. Transaction records we must keep by law are retained securely.</p>",
        "Your Glowbe Nexus account has been closed. Transaction records we must keep by law are retained securely.",
        "account-deleted"
      )
      .catch((error) => console.error("Account deletion email failed:", error));

    res.json({ success: true, message: "Account deleted" });
  } catch (error) {
    console.error("Account deletion error:", error);
    res.status(500).json({ success: false, message: "Could not delete your account right now." });
  }
});

router.post(
  "/me/identity",
  authenticateToken,
  authStrictLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const country = String(req.body?.country || "").trim().toUpperCase();
      const bvn = String(req.body?.bvn || "").replace(/\D/g, "");
      const dob = parseDateOfBirth(req.body?.dateOfBirth);

      if (country !== "NG") {
        res.status(400).json({
          success: false,
          field: "country",
          message: "Only Nigerian IDs are supported right now.",
        });
        return;
      }
      if (bvn.length !== 11) {
        res.status(400).json({ success: false, field: "bvn", message: "BVN must be 11 digits." });
        return;
      }
      if (!dob || dob > new Date()) {
        res.status(400).json({ success: false, field: "dateOfBirth", message: "Enter a valid date of birth." });
        return;
      }
      if (ageOn(dob) < 18) {
        res.status(400).json({
          success: false,
          field: "dateOfBirth",
          message: "You must be at least 18 years old to open a wallet.",
        });
        return;
      }

      const userId = req.user!.id;
      const bvnHash = crypto.createHash("sha256").update(`glowbe:bvn:${bvn}`).digest("hex");

      // Identity only. Funds stay in the Glowbe master settlement account;
      // user balances are tracked on the internal wallets + ledger (no per-user VA).
      const user = await queryOne<PublicUser>(
        `update users set
           identity_country = $1,
           date_of_birth = $2,
           bvn_hash = $3,
           bvn_last4 = $4,
           identity_submitted_at = now(),
           updated_at = now()
         where user_id = $5
         returning ${PUBLIC_USER_FIELDS}`,
        [country, dob.toISOString().slice(0, 10), bvnHash, bvn.slice(-4), userId]
      );

      safeNotify(
        notifyUser({
          userId,
          kind: "kyc",
          category: "Security",
          icon: "monitor",
          title: "Identity submitted",
          body: "We saved your verification details.",
          href: "/dashboard",
        })
      );
      safeNotify(
        notifyAdmins({
          prefId: "n2",
          icon: "shield",
          title: "Identity submitted",
          body: `${req.user!.name || "A user"} is waiting for review.`,
          href: "/users",
        })
      );

      res.status(200).json({
        success: true,
        message: "Identity saved. Fund your wallet with Paystack or Flutterwave.",
        data: { user },
      });
    } catch (error) {
      console.error("Identity submit error:", error);
      res.status(500).json({
        success: false,
        message: "We couldn't save your identity right now. Please try again.",
      });
    }
  }
);

export default router;
