import { v2 as cloudinary } from "cloudinary";

function envConfigured() {
  if (process.env.CLOUDINARY_URL?.trim()) return true;
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME?.trim() &&
      process.env.CLOUDINARY_API_KEY?.trim() &&
      process.env.CLOUDINARY_API_SECRET?.trim()
  );
}

/**
 * Accepts either CLOUDINARY_URL (cloudinary://key:secret@cloud) or the three
 * CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET vars.
 *
 * Always re-apply from process.env so a late-loaded .env still works, and so
 * we never trust cloudinary.config()'s readback (some versions omit api_secret).
 */
export function getCloudinary() {
  if (envConfigured()) {
    if (process.env.CLOUDINARY_URL?.trim()) {
      cloudinary.config(true);
    } else {
      cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME!.trim(),
        api_key: process.env.CLOUDINARY_API_KEY!.trim(),
        api_secret: process.env.CLOUDINARY_API_SECRET!.trim(),
        secure: true,
      });
    }
  }
  return cloudinary;
}

export function isCloudinaryConfigured() {
  return envConfigured();
}

export function avatarFolder() {
  return process.env.CLOUDINARY_AVATAR_FOLDER?.trim() || "glowbe-nexus/avatars";
}
