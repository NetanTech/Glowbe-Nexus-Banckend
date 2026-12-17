import express, { Response } from "express";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { emailService } from "../services/emailService";
import { notifyAdmins, safeNotify } from "../services/notificationService";
import {
  SUPPORT_CATEGORIES,
  addUserReply,
  createTicket,
  getUserTicket,
  listUserTickets,
  markTicketRead,
  setUserStatus,
} from "../services/supportService";

const router = express.Router();

function clean(value: unknown, max: number) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function routeParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}

router.use(authenticateToken);

router.get("/tickets", async (req: AuthRequest, res: Response) => {
  try {
    const tickets = await listUserTickets(req.user!.id);
    res.json({ success: true, data: { tickets } });
  } catch (error) {
    console.error("List support tickets error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/tickets/:reference", async (req: AuthRequest, res: Response) => {
  try {
    const ticket = await getUserTicket(req.user!.id, routeParam(req.params.reference));
    if (!ticket) {
      res.status(404).json({ success: false, message: "Ticket not found" });
      return;
    }
    res.json({ success: true, data: { ticket } });
  } catch (error) {
    console.error("Get support ticket error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/tickets", async (req: AuthRequest, res: Response) => {
  try {
    const subject = clean(req.body?.subject, 120);
    const category = clean(req.body?.category, 40);
    const message = clean(req.body?.message, 4000);
    const relatedRef = clean(req.body?.relatedRef, 80);
    if (!subject || !message) {
      res.status(400).json({ success: false, message: "Subject and message are required" });
      return;
    }
    if (!SUPPORT_CATEGORIES.includes(category as (typeof SUPPORT_CATEGORIES)[number])) {
      res.status(400).json({ success: false, message: "Choose a support category" });
      return;
    }

    const ticket = await createTicket({
      userId: req.user!.id,
      userName: req.user!.name || "You",
      subject,
      category,
      message,
      relatedRef: relatedRef || undefined,
      attachmentName: clean(req.body?.attachmentName, 180) || undefined,
      attachmentSize: clean(req.body?.attachmentSize, 40) || undefined,
    });

    const inbox = (process.env.SUPPORT_EMAIL || "support@glowbenexus.com").trim();
    void emailService
      .sendMail(
        inbox,
        `New support ticket ${ticket.id}`,
        `<p><strong>${req.user!.name}</strong> (${req.user!.email}) opened <strong>${ticket.id}</strong>.</p><p>${subject}</p><p>${message}</p>`,
        `${req.user!.name} <${req.user!.email}> opened ${ticket.id}\n${subject}\n\n${message}`,
        "support-new-ticket"
      )
      .catch((err) => console.error("Support inbox email failed:", err));

    safeNotify(
      notifyAdmins({
        icon: "messages",
        title: `New ticket ${ticket.id}`,
        body: `${req.user!.name || "A user"}: ${subject}`,
        href: "/support",
      })
    );

    res.status(201).json({ success: true, data: { ticket } });
  } catch (error) {
    console.error("Create support ticket error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/tickets/:reference/reply", async (req: AuthRequest, res: Response) => {
  try {
    const body = clean(req.body?.body, 4000);
    if (!body) {
      res.status(400).json({ success: false, message: "Write a message before sending." });
      return;
    }
    const ticket = await addUserReply({
      userId: req.user!.id,
      userName: req.user!.name || "You",
      reference: routeParam(req.params.reference),
      body,
      attachmentName: clean(req.body?.attachmentName, 180) || undefined,
      attachmentSize: clean(req.body?.attachmentSize, 40) || undefined,
    });
    if (!ticket) {
      res.status(404).json({ success: false, message: "Ticket not found" });
      return;
    }
    safeNotify(
      notifyAdmins({
        icon: "messages",
        title: `Reply on ${ticket.id}`,
        body: `${req.user!.name || "A user"}: ${body.slice(0, 140)}`,
        href: "/support",
      })
    );
    res.json({ success: true, data: { ticket } });
  } catch (error) {
    console.error("Support reply error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/tickets/:reference/resolve", async (req: AuthRequest, res: Response) => {
  try {
    const ticket = await setUserStatus(
      req.user!.id,
      routeParam(req.params.reference),
      "resolved",
      "Marked as resolved by you"
    );
    if (!ticket) {
      res.status(404).json({ success: false, message: "Ticket not found" });
      return;
    }
    safeNotify(
      notifyAdmins({
        icon: "messages",
        title: `${ticket.id} marked resolved`,
        body: `${req.user!.name || "The user"} closed this ticket.`,
        href: "/support",
      })
    );
    res.json({ success: true, data: { ticket } });
  } catch (error) {
    console.error("Resolve ticket error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/tickets/:reference/reopen", async (req: AuthRequest, res: Response) => {
  try {
    const ticket = await setUserStatus(req.user!.id, routeParam(req.params.reference), "open", "Reopened by you");
    if (!ticket) {
      res.status(404).json({ success: false, message: "Ticket not found" });
      return;
    }
    res.json({ success: true, data: { ticket } });
  } catch (error) {
    console.error("Reopen ticket error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/tickets/:reference/read", async (req: AuthRequest, res: Response) => {
  try {
    const ticket = await markTicketRead(req.user!.id, routeParam(req.params.reference));
    if (!ticket) {
      res.status(404).json({ success: false, message: "Ticket not found" });
      return;
    }
    res.json({ success: true, data: { ticket } });
  } catch (error) {
    console.error("Mark ticket read error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
