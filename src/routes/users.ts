import express, { NextFunction, Response } from "express";
import multer from "multer";
import type { UploadApiResponse } from "cloudinary";
import { queryOne } from "../config/database";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { avatarFolder, getCloudinary, isCloudinaryConfigured } from "../config/cloudinary";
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

export default router;
