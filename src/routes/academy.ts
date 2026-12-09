import express, { Request, Response } from "express";
import crypto from "crypto";
import { query, queryOne } from "../config/database";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { authStrictLimiter } from "../middleware/rateLimit";
import {
  debitWallet,
  ensureUserWallets,
  getWallet,
  serializeWallet,
} from "../services/walletService";

const router = express.Router();

type CourseRow = {
  course_id: string;
  title: string;
  level: string;
  description: string;
  badge: string;
  image_url: string | null;
  price: string;
  currency: "NGN" | "USD";
  access_type: "lifetime" | "days";
  access_days: number | null;
  access_url: string;
  link_label: string;
  link_host: string;
  active: boolean;
  sort_order: number;
};

type PurchaseRow = {
  purchase_id: string;
  user_id: string;
  category: string;
  product_id: string;
  title: string;
  badge: string | null;
  currency: "NGN" | "USD";
  amount: string;
  status: string;
  reference: string;
  access_url: string;
  link_label: string;
  link_host: string;
  plan: string | null;
  paid_with: string | null;
  access_starts_at: string;
  access_ends_at: string | null;
  created_at: string;
};

function serializeCourse(row: CourseRow) {
  return {
    id: row.course_id,
    title: row.title,
    level: row.level,
    description: row.description,
    badge: row.badge,
    imageUrl: row.image_url,
    price: Number(row.price),
    currency: row.currency,
    accessType: row.access_type,
    accessDays: row.access_days,
    linkLabel: row.link_label,
    linkHost: row.link_host,
    plan:
      row.access_type === "lifetime"
        ? "Lifetime access"
        : `${row.access_days}-day access`,
    href:
      row.course_id === "market-mastery"
        ? "/market-mastery"
        : `/academy#${row.course_id}`,
  };
}

function serializePurchase(row: PurchaseRow) {
  const ends = row.access_ends_at ? new Date(row.access_ends_at) : null;
  const now = Date.now();
  const expiringInDays =
    ends && ends.getTime() > now
      ? Math.ceil((ends.getTime() - now) / (24 * 60 * 60 * 1000))
      : undefined;

  return {
    id: row.reference,
    purchaseId: row.purchase_id,
    title: row.title,
    badge: row.badge,
    category: row.category,
    productId: row.product_id,
    currency: row.currency,
    amount: Number(row.amount),
    status: row.status,
    reference: row.reference,
    accessUrl: row.access_url,
    linkLabel: row.link_label,
    linkHost: row.link_host,
    plan: row.plan,
    paidWith: row.paid_with,
    purchasedAt: row.created_at,
    accessStartsAt: row.access_starts_at,
    accessEndsAt: row.access_ends_at,
    expiringInDays,
  };
}

function makeOrderRef() {
  return `ORD-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
}

router.get("/courses", async (_req: Request, res: Response) => {
  try {
    const rows = await query<CourseRow>(
      `select * from academy_courses where active = true order by sort_order asc, title asc`
    );
    res.json({ success: true, data: { courses: rows.map(serializeCourse) } });
  } catch (error) {
    console.error("List courses error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/courses/:courseId", async (req: Request, res: Response) => {
  try {
    const row = await queryOne<CourseRow>(
      `select * from academy_courses where course_id = $1 and active = true`,
      [req.params.courseId]
    );
    if (!row) {
      res.status(404).json({ success: false, message: "Course not found" });
      return;
    }
    res.json({ success: true, data: { course: serializeCourse(row) } });
  } catch (error) {
    console.error("Get course error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post(
  "/courses/:courseId/purchase",
  authenticateToken,
  authStrictLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const course = await queryOne<CourseRow>(
        `select * from academy_courses where course_id = $1 and active = true`,
        [req.params.courseId]
      );
      if (!course) {
        res.status(404).json({ success: false, message: "Course not found" });
        return;
      }

      await ensureUserWallets(req.user!.id);

      const active = await queryOne<{ purchase_id: string }>(
        `select purchase_id from purchases
         where user_id = $1
           and category = 'Courses'
           and product_id = $2
           and status = 'Active'
           and (access_ends_at is null or access_ends_at > now())
         limit 1`,
        [req.user!.id, course.course_id]
      );
      if (active) {
        res.status(400).json({
          success: false,
          message: "You already have active access to this course.",
        });
        return;
      }

      const wallet = await getWallet(req.user!.id, course.currency);
      const available = wallet ? Number(wallet.available) : 0;
      const price = Number(course.price);
      if (available < price) {
        res.status(400).json({
          success: false,
          message: `Insufficient ${course.currency} wallet balance. Fund your ${course.currency} wallet to buy this course.`,
          data: {
            required: price,
            available,
            currency: course.currency,
          },
        });
        return;
      }

      const reference = makeOrderRef();
      const accessEndsAt =
        course.access_type === "days" && course.access_days
          ? new Date(Date.now() + course.access_days * 24 * 60 * 60 * 1000)
          : null;

      try {
        await debitWallet({
          userId: req.user!.id,
          currency: course.currency,
          amount: price,
          reference,
          provider: "wallet",
          description: `Academy: ${course.title}`,
          metadata: { course_id: course.course_id, category: "Courses" },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not debit wallet";
        res.status(400).json({ success: false, message });
        return;
      }

      const plan =
        course.access_type === "lifetime"
          ? "Lifetime access"
          : `${course.access_days}-day access`;

      const purchase = await queryOne<PurchaseRow>(
        `insert into purchases (
           user_id, category, product_id, title, badge, currency, amount, status,
           reference, access_url, link_label, link_host, plan, paid_with,
           access_ends_at, metadata
         ) values (
           $1, 'Courses', $2, $3, $4, $5, $6, 'Active',
           $7, $8, $9, $10, $11, $12,
           $13, $14::jsonb
         )
         returning *`,
        [
          req.user!.id,
          course.course_id,
          course.title,
          course.badge,
          course.currency,
          price,
          reference,
          course.access_url,
          course.link_label,
          course.link_host,
          plan,
          `${course.currency} wallet`,
          accessEndsAt,
          JSON.stringify({ course_id: course.course_id }),
        ]
      );

      const wallets = await ensureUserWallets(req.user!.id);

      res.status(201).json({
        success: true,
        message: "Course purchased successfully",
        data: {
          purchase: serializePurchase(purchase!),
          wallets: wallets.map(serializeWallet),
        },
      });
    } catch (error) {
      console.error("Purchase course error:", error);
      res.status(500).json({ success: false, message: "Something went wrong!" });
    }
  }
);

router.get("/purchases", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const rows = await query<PurchaseRow>(
      `select * from purchases
       where user_id = $1
       order by created_at desc`,
      [req.user!.id]
    );

    // Mark expired courses
    await query(
      `update purchases
       set status = 'Expired', updated_at = now()
       where user_id = $1
         and category = 'Courses'
         and status = 'Active'
         and access_ends_at is not null
         and access_ends_at <= now()`,
      [req.user!.id]
    );

    const fresh = await query<PurchaseRow>(
      `select * from purchases where user_id = $1 order by created_at desc`,
      [req.user!.id]
    );

    res.json({
      success: true,
      data: { purchases: (fresh.length ? fresh : rows).map(serializePurchase) },
    });
  } catch (error) {
    console.error("List purchases error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
