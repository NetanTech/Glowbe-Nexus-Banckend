import crypto from "crypto";
import { query, queryOne } from "../config/database";

export const SUPPORT_CATEGORIES = [
  "Withdrawals",
  "Deposits",
  "Investments",
  "Courses",
  "Mentorship",
  "Verification",
  "Account",
] as const;

export type TicketStatus = "open" | "in_progress" | "awaiting_user" | "resolved" | "closed";
export type TicketPriority = "high" | "normal" | "low";

export type TicketRow = {
  ticket_id: string;
  reference: string;
  user_id: string;
  subject: string;
  category: string;
  status: TicketStatus;
  priority: TicketPriority;
  assignee_id: string | null;
  assignee_name: string | null;
  related_ref: string | null;
  user_unread: boolean;
  created_at: string;
  updated_at: string;
  user_name?: string;
  user_email?: string;
};

export type MessageRow = {
  message_id: string;
  ticket_id: string;
  author_role: "user" | "agent" | "system";
  author_id: string | null;
  author_name: string | null;
  body: string;
  attachment_name: string | null;
  attachment_size: string | null;
  created_at: string;
};

const USER_STATUS: Record<TicketStatus, string> = {
  open: "Open",
  in_progress: "In progress",
  awaiting_user: "Awaiting reply",
  resolved: "Resolved",
  closed: "Resolved",
};

const ADMIN_STATUS: Record<TicketStatus, string> = {
  open: "Open",
  in_progress: "In progress",
  awaiting_user: "Awaiting user",
  resolved: "Resolved",
  closed: "Closed",
};

const PRIORITY_LABEL: Record<TicketPriority, "High" | "Normal" | "Low"> = {
  high: "High",
  normal: "Normal",
  low: "Low",
};

let tablesReady: Promise<void> | null = null;

export function ensureSupportTables() {
  if (!tablesReady) {
    tablesReady = (async () => {
      await query(`
        create table if not exists public.support_tickets (
          ticket_id uuid primary key default gen_random_uuid(),
          reference text not null unique,
          user_id uuid not null references public.users (user_id),
          subject text not null,
          category text not null,
          status text not null default 'open',
          priority text not null default 'normal',
          assignee_id uuid,
          assignee_name text,
          related_ref text,
          user_unread boolean not null default false,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now()
        )`);
      await query(`
        create table if not exists public.support_messages (
          message_id uuid primary key default gen_random_uuid(),
          ticket_id uuid not null references public.support_tickets (ticket_id) on delete cascade,
          author_role text not null,
          author_id uuid,
          author_name text,
          body text not null,
          attachment_name text,
          attachment_size text,
          created_at timestamptz not null default now()
        )`);
    })();
  }
  return tablesReady;
}

function wat(value: string | Date, withYear: boolean) {
  const date = new Date(value);
  const parts = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: withYear ? "numeric" : undefined,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Africa/Lagos",
  }).format(date);
  return parts.replace(",", "");
}

function relative(value: string | Date) {
  const mins = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 60000));
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

function initials(name: string) {
  return name
    .split(" ")
    .map((part) => part[0])
    .filter(Boolean)
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function avatarColor(name: string) {
  const colors = ["#2A446B", "#0E8938", "#AD7311", "#6C6C6C", "#D42620"];
  const sum = name.split("").reduce((n, ch) => n + ch.charCodeAt(0), 0);
  return colors[sum % colors.length];
}

function attachment(row: MessageRow) {
  if (!row.attachment_name) return undefined;
  return { name: row.attachment_name, size: row.attachment_size || "" };
}

export function serializeUserTicket(ticket: TicketRow, messages: MessageRow[]) {
  const last = messages[messages.length - 1];
  return {
    id: ticket.reference,
    subject: ticket.subject,
    category: ticket.category,
    status: USER_STATUS[ticket.status] || "Open",
    priority: PRIORITY_LABEL[ticket.priority] === "Low" ? "Normal" : PRIORITY_LABEL[ticket.priority],
    assignee: ticket.assignee_name || undefined,
    openedAt: wat(ticket.created_at, true),
    lastReplyAt: wat(last?.created_at || ticket.updated_at, true),
    updated: relative(ticket.updated_at),
    unread: ticket.user_unread,
    relatedTxId: ticket.related_ref || undefined,
    messages: messages.map((m) => ({
      id: m.message_id,
      author: m.author_role,
      name: m.author_role === "user" ? "You" : m.author_name || undefined,
      time: wat(m.created_at, false),
      body: m.body,
      attachment: attachment(m),
    })),
  };
}

export function serializeAdminTicket(ticket: TicketRow) {
  const name = ticket.user_name || "User";
  return {
    id: ticket.ticket_id,
    ticketId: ticket.reference,
    title: ticket.subject,
    userName: name,
    userEmail: ticket.user_email || "",
    initials: initials(name),
    avatarColor: avatarColor(name),
    category: ticket.category,
    priority: PRIORITY_LABEL[ticket.priority],
    assignee: ticket.assignee_name || "Unassigned",
    lastUpdate: relative(ticket.updated_at),
    status: ADMIN_STATUS[ticket.status],
    relatedRef: ticket.related_ref,
  };
}

export function serializeAdminDetail(ticket: TicketRow, messages: MessageRow[]) {
  return {
    ...serializeAdminTicket(ticket),
    messages: messages.map((m) => ({
      id: m.message_id,
      author: m.author_role,
      name: m.author_name || (m.author_role === "user" ? ticket.user_name : "Support"),
      time: wat(m.created_at, true),
      body: m.body,
      attachment: attachment(m),
    })),
  };
}

async function messagesFor(ticketId: string) {
  return query<MessageRow>(
    `select * from support_messages where ticket_id = $1 order by created_at asc`,
    [ticketId]
  );
}

export async function listUserTickets(userId: string) {
  await ensureSupportTables();
  const rows = await query<TicketRow>(
    `select * from support_tickets where user_id = $1 order by updated_at desc`,
    [userId]
  );
  const tickets = [];
  for (const row of rows) {
    tickets.push(serializeUserTicket(row, await messagesFor(row.ticket_id)));
  }
  return tickets;
}

export async function getUserTicket(userId: string, reference: string) {
  await ensureSupportTables();
  const row = await queryOne<TicketRow>(
    `select * from support_tickets where user_id = $1 and reference = $2`,
    [userId, reference]
  );
  if (!row) return null;
  return serializeUserTicket(row, await messagesFor(row.ticket_id));
}

async function nextReference() {
  for (let i = 0; i < 5; i += 1) {
    const reference = `TCK-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const taken = await queryOne(`select 1 from support_tickets where reference = $1`, [reference]);
    if (!taken) return reference;
  }
  return `TCK-${Date.now().toString(36).toUpperCase()}`;
}

export async function createTicket(input: {
  userId: string;
  userName: string;
  subject: string;
  category: string;
  message: string;
  relatedRef?: string;
  attachmentName?: string;
  attachmentSize?: string;
}) {
  await ensureSupportTables();
  const reference = await nextReference();
  const ticket = await queryOne<TicketRow>(
    `insert into support_tickets (reference, user_id, subject, category, related_ref)
     values ($1, $2, $3, $4, $5)
     returning *`,
    [reference, input.userId, input.subject, input.category, input.relatedRef || null]
  );
  await query(
    `insert into support_messages (ticket_id, author_role, author_id, author_name, body, attachment_name, attachment_size)
     values ($1, 'user', $2, $3, $4, $5, $6)`,
    [
      ticket!.ticket_id,
      input.userId,
      input.userName,
      input.message,
      input.attachmentName || null,
      input.attachmentSize || null,
    ]
  );
  return serializeUserTicket(ticket!, await messagesFor(ticket!.ticket_id));
}

export async function addUserReply(input: {
  userId: string;
  userName: string;
  reference: string;
  body: string;
  attachmentName?: string;
  attachmentSize?: string;
}) {
  await ensureSupportTables();
  const ticket = await queryOne<TicketRow>(
    `select * from support_tickets where user_id = $1 and reference = $2`,
    [input.userId, input.reference]
  );
  if (!ticket) return null;
  await query(
    `insert into support_messages (ticket_id, author_role, author_id, author_name, body, attachment_name, attachment_size)
     values ($1, 'user', $2, $3, $4, $5, $6)`,
    [ticket.ticket_id, input.userId, input.userName, input.body, input.attachmentName || null, input.attachmentSize || null]
  );
  const nextStatus: TicketStatus =
    ticket.status === "resolved" || ticket.status === "closed" ? "open" : "in_progress";
  const updated = await queryOne<TicketRow>(
    `update support_tickets
     set status = $2, user_unread = false, updated_at = now()
     where ticket_id = $1
     returning *`,
    [ticket.ticket_id, nextStatus]
  );
  return serializeUserTicket(updated!, await messagesFor(ticket.ticket_id));
}

export async function setUserStatus(userId: string, reference: string, status: "resolved" | "open", note: string) {
  await ensureSupportTables();
  const ticket = await queryOne<TicketRow>(
    `select * from support_tickets where user_id = $1 and reference = $2`,
    [userId, reference]
  );
  if (!ticket) return null;
  await query(
    `insert into support_messages (ticket_id, author_role, body) values ($1, 'system', $2)`,
    [ticket.ticket_id, note]
  );
  const updated = await queryOne<TicketRow>(
    `update support_tickets set status = $2, user_unread = false, updated_at = now() where ticket_id = $1 returning *`,
    [ticket.ticket_id, status]
  );
  return serializeUserTicket(updated!, await messagesFor(ticket.ticket_id));
}

export async function markTicketRead(userId: string, reference: string) {
  await ensureSupportTables();
  const updated = await queryOne<TicketRow>(
    `update support_tickets set user_unread = false
     where user_id = $1 and reference = $2
     returning *`,
    [userId, reference]
  );
  if (!updated) return null;
  return serializeUserTicket(updated, await messagesFor(updated.ticket_id));
}

export async function listAdminTickets(userId?: string) {
  await ensureSupportTables();
  const rows = await query<TicketRow>(
    `select t.*, u.name as user_name, u.email as user_email
     from support_tickets t
     join users u on u.user_id = t.user_id
     where ($1::uuid is null or t.user_id = $1::uuid)
     order by t.updated_at desc`,
    [userId || null]
  );
  return rows.map(serializeAdminTicket);
}

export async function getAdminTicket(idOrRef: string) {
  await ensureSupportTables();
  await ensureSupportTables();
  const row = await queryOne<TicketRow>(
    `select t.*, u.name as user_name, u.email as user_email
     from support_tickets t
     join users u on u.user_id = t.user_id
     where t.ticket_id::text = $1 or t.reference = $1`,
    [idOrRef]
  );
  if (!row) return null;
  return { row, detail: serializeAdminDetail(row, await messagesFor(row.ticket_id)) };
}

export async function addAdminReply(input: {
  idOrRef: string;
  adminId: string;
  adminName: string;
  body: string;
}) {
  const found = await getAdminTicket(input.idOrRef);
  if (!found) return null;
  await query(
    `insert into support_messages (ticket_id, author_role, author_id, author_name, body)
     values ($1, 'agent', $2, $3, $4)`,
    [found.row.ticket_id, input.adminId, input.adminName, input.body]
  );
  await query(
    `update support_tickets
     set status = 'awaiting_user',
         assignee_id = coalesce(assignee_id, $2),
         assignee_name = coalesce(assignee_name, $3),
         user_unread = true,
         updated_at = now()
     where ticket_id = $1`,
    [found.row.ticket_id, input.adminId, input.adminName]
  );
  return (await getAdminTicket(found.row.ticket_id))!.detail;
}

export async function updateAdminTicket(input: {
  idOrRef: string;
  status?: TicketStatus;
  priority?: TicketPriority;
  assigneeId?: string | null;
  assigneeName?: string | null;
  note?: string;
}) {
  const found = await getAdminTicket(input.idOrRef);
  if (!found) return null;
  if (input.note) {
    await query(
      `insert into support_messages (ticket_id, author_role, body) values ($1, 'system', $2)`,
      [found.row.ticket_id, input.note]
    );
  }
  await query(
    `update support_tickets set
       status = coalesce($2, status),
       priority = coalesce($3, priority),
       assignee_id = case when $4::boolean then $5::uuid else assignee_id end,
       assignee_name = case when $4::boolean then $6 else assignee_name end,
       user_unread = case when $2 in ('awaiting_user', 'resolved', 'closed') then true else user_unread end,
       updated_at = now()
     where ticket_id = $1`,
    [
      found.row.ticket_id,
      input.status || null,
      input.priority || null,
      input.assigneeId !== undefined || input.assigneeName !== undefined,
      input.assigneeId ?? null,
      input.assigneeName ?? null,
    ]
  );
  return (await getAdminTicket(found.row.ticket_id))!.detail;
}
