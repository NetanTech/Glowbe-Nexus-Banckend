import express, { Response } from "express";
import { authenticateToken, AuthRequest, requireAdmin } from "../middleware/auth";
import {
  getAdminPrefs,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  saveAdminPrefs,
} from "../services/notificationService";

const router = express.Router();

function routeParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}

router.use(authenticateToken, requireAdmin);

router.get("/", async (req: AuthRequest, res: Response) => {
  try {
    const notifications = await listNotifications(req.user!.id, "admin");
    res.json({ success: true, data: { notifications } });
  } catch (error) {
    console.error("Admin list notifications error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/preferences", async (req: AuthRequest, res: Response) => {
  try {
    const preferences = await getAdminPrefs(req.user!.id);
    res.json({ success: true, data: { preferences } });
  } catch (error) {
    console.error("Admin notification preferences error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.put("/preferences", async (req: AuthRequest, res: Response) => {
  try {
    const preferences = await saveAdminPrefs(req.user!.id, req.body?.preferences ?? req.body);
    res.json({ success: true, data: { preferences } });
  } catch (error) {
    console.error("Save admin notification preferences error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/read-all", async (req: AuthRequest, res: Response) => {
  try {
    await markAllNotificationsRead(req.user!.id, "admin");
    res.json({ success: true });
  } catch (error) {
    console.error("Admin mark notifications read error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/:id/read", async (req: AuthRequest, res: Response) => {
  try {
    const notification = await markNotificationRead(req.user!.id, "admin", routeParam(req.params.id));
    if (!notification) {
      res.status(404).json({ success: false, message: "Notification not found" });
      return;
    }
    res.json({ success: true, data: { notification } });
  } catch (error) {
    console.error("Admin mark notification read error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
