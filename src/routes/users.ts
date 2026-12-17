import crypto from "crypto";
import express, { NextFunction, Response } from "express";
import multer from "multer";
import { authStrictLimiter } from "../middleware/rateLimit";
import type { UploadApiResponse } from "cloudinary";
import { queryOne } from "../config/database";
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
