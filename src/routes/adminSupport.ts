import express, { Response } from "express";
import { queryOne } from "../config/database";
import { authenticateToken, AuthRequest, requireAdmin } from "../middleware/auth";
import { emailService } from "../services/emailService";
import { emailAllowed, notifyUser, safeNotify } from "../services/notificationService";
import {
  addAdminReply,
  getAdminTicket,
  listAdminTickets,
  updateAdminTicket,
  type TicketPriority,
  type TicketStatus,
} from "../services/supportService";

const router = express.Router();

const STATUSES: TicketStatus[] = ["open", "in_progress", "awaiting_user", "resolved", "closed"];
const PRIORITIES: TicketPriority[] = ["high", "normal", "low"];

const STATUS_FROM_LABEL: Record<string, TicketStatus> = {
  Open: "open",
  "In progress": "in_progress",
  "Awaiting user": "awaiting_user",
  Resolved: "resolved",
  Closed: "closed",
};

function routeParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}

const PRIORITY_FROM_LABEL: Record<string, TicketPriority> = {
  High: "high",
  Normal: "normal",
  Low: "low",
};

router.use(authenticateToken, requireAdmin);

router.get("/tickets", async (req: AuthRequest, res: Response) => {
  try {
    const raw = req.query.userId;
    const userId = typeof raw === "string" && /^[0-9a-f-]{36}$/i.test(raw) ? raw : undefined;
    const tickets = await listAdminTickets(userId);
    res.json({ success: true, data: { tickets } });
  } catch (error) {
    console.error("Admin list tickets error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/tickets/:id", async (req: AuthRequest, res: Response) => {
  try {
    const found = await getAdminTicket(routeParam(req.params.id));
    if (!found) {
      res.status(404).json({ success: false, message: "Ticket not found" });
      return;
    }
    res.json({ success: true, data: { ticket: found.detail } });
  } catch (error) {
    console.error("Admin get ticket error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/tickets/:id/reply", async (req: AuthRequest, res: Response) => {
  try {
    const body = typeof req.body?.body === "string" ? req.body.body.trim().slice(0, 4000) : "";
    if (!body) {
      res.status(400).json({ success: false, message: "Write a reply first." });
      return;
    }
    const ticket = await addAdminReply({
      idOrRef: routeParam(req.params.id),
      adminId: req.user!.id,
      adminName: req.user!.name || "Support",
      body,
    });
    if (!ticket) {
      res.status(404).json({ success: false, message: "Ticket not found" });
      return;
    }
    const buyer = await queryOne<{ user_id: string }>(
      `select user_id from support_tickets where reference = $1`,
      [ticket.ticketId]
    );
    if (ticket.userEmail && buyer && (await emailAllowed(buyer.user_id, "support"))) {
      const front = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
      void emailService
        .sendMail(
          ticket.userEmail,
          `Reply on ${ticket.ticketId}`,
          `<p>Support replied on <strong>${ticket.title}</strong>.</p><p>${body}</p><p><a href="${front}/support/${ticket.ticketId}">Open the ticket</a></p>`,
          `Support replied on ${ticket.title}\n\n${body}\n\n${front}/support/${ticket.ticketId}`,
          "support-reply"
        )
        .catch((err) => console.error("Support reply email failed:", err));
    }
    if (buyer) {
      safeNotify(
        notifyUser({
          userId: buyer.user_id,
          kind: "support",
          category: "Support",
          icon: "chat",
          title: `Support replied to ${ticket.ticketId}`,
          body: body.slice(0, 180),
          href: `/support/${ticket.ticketId}`,
          skipEmail: true,
        })
      );
    }
    res.json({ success: true, data: { ticket } });
  } catch (error) {
    console.error("Admin reply error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.patch("/tickets/:id", async (req: AuthRequest, res: Response) => {
  try {
    const statusLabel = typeof req.body?.status === "string" ? req.body.status : "";
    const priorityLabel = typeof req.body?.priority === "string" ? req.body.priority : "";
    const status = statusLabel ? STATUS_FROM_LABEL[statusLabel] : undefined;
    const priority = priorityLabel ? PRIORITY_FROM_LABEL[priorityLabel] : undefined;
    if (statusLabel && !STATUSES.includes(status!)) {
      res.status(400).json({ success: false, message: "Unknown ticket status" });
      return;
    }
    if (priorityLabel && !PRIORITIES.includes(priority!)) {
      res.status(400).json({ success: false, message: "Unknown priority" });
      return;
    }

    let assigneeId: string | null | undefined;
    let assigneeName: string | null | undefined;
    if (req.body?.assignee === "me") {
      assigneeId = req.user!.id;
      assigneeName = req.user!.name || "Support";
    } else if (req.body?.assignee === "unassigned") {
      assigneeId = null;
      assigneeName = null;
    }

    const note =
      statusLabel && status
        ? `Status changed to ${statusLabel}`
        : req.body?.assignee === "me"
          ? `Assigned to ${req.user!.name || "Support"}`
          : req.body?.assignee === "unassigned"
            ? "Assignee cleared"
            : undefined;

    const ticket = await updateAdminTicket({
      idOrRef: routeParam(req.params.id),
      status,
      priority,
      assigneeId,
      assigneeName,
      note,
    });
    if (!ticket) {
      res.status(404).json({ success: false, message: "Ticket not found" });
      return;
    }
    res.json({ success: true, data: { ticket } });
  } catch (error) {
    console.error("Admin update ticket error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
