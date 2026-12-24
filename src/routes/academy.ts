import express, { Request, Response } from "express";
import crypto from "crypto";
import { query, queryOne } from "../config/database";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { notifyAdmins, notifyUser, safeNotify } from "../services/notificationService";
import { authStrictLimiter } from "../middleware/rateLimit";
import {
  accessStatusToPurchaseStatus,
  getCourse,
  listActiveCourses,
  ngnFromUsd,
  parseFeatures,
  parseVideoIds,
  playlistFor,
  unlockedCoursesFor,
  usdNgnRate,
  type AcademyCourseRow,
  type CoursePurchaseRow,
} from "../services/academyAccessService";
import {
  sendAcademyAccessRequestEmail,
} from "../services/emailService";
import {
  debitPurchase,
  ensureUserWallets,
  purchaseCoverage,
  serializeWallet,
} from "../services/walletService";

const router = express.Router();

function frontendBase() {
  return (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
}

function adminBase() {
  return (
    process.env.ADMIN_FRONTEND_URL ||
    process.env.FRONTEND_ADMIN_URL ||
    "http://localhost:3001"
  ).replace(/\/+$/, "");
}

function serializeCourse(row: AcademyCourseRow) {
  const price = Number(row.price);
  const currency = row.currency;
  const priceUsd = currency === "USD" ? price : Math.round((price / usdNgnRate()) * 100) / 100;
  const priceNgn = currency === "NGN" ? price : ngnFromUsd(price);
  return {
    id: row.course_id,
    title: row.title,
    level: row.level,
    levelRank: row.level_rank,
    description: row.description,
    features: parseFeatures(row.features),
    badge: row.badge,
    imageUrl: row.image_url,
    price,
    priceUsd,
    priceNgn,
    renewalPrice: row.renewal_price != null ? Number(row.renewal_price) : null,
    currency,
    accessType: row.access_type,
    accessDays: row.access_days,
    youtubePlaylistUrl: playlistFor(row),
    videoIds: parseVideoIds(row.video_ids),
    linkLabel: row.link_label || "YouTube playlist",
    linkHost: row.link_host || "YouTube",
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

function buyerFacingStatus(accessStatus: string | null, endsAt: string | null) {
  if (accessStatus === "pending") return "waiting_for_access";
  if (accessStatus === "granted") {
    if (endsAt && new Date(endsAt).getTime() <= Date.now()) return "expired";
    return "ready";
  }
  if (accessStatus === "expired" || accessStatus === "removed") return "expired";
  return accessStatus || "waiting_for_access";
}

function serializePurchase(row: CoursePurchaseRow, unlocked?: AcademyCourseRow[]) {
  const ends = row.access_ends_at ? new Date(row.access_ends_at) : null;
  const now = Date.now();
  const expiringInDays =
    ends && ends.getTime() > now
      ? Math.ceil((ends.getTime() - now) / (24 * 60 * 60 * 1000))
      : undefined;

  const courses =
    unlocked?.map((c) => ({
      id: c.course_id,
      title: c.title,
      playlistUrl:
        row.access_status === "granted" ? playlistFor(c) : null,
      status: buyerFacingStatus(row.access_status, row.access_ends_at),
    })) ?? [];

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
    accessStatus: row.access_status,
    googleEmail: row.google_email,
    isRenewal: Boolean(row.is_renewal),
    reference: row.reference,
    accessUrl: row.access_status === "granted" ? row.access_url : "",
    linkLabel: row.link_label,
    linkHost: row.link_host,
    plan: row.plan,
    paidWith: row.paid_with,
    purchasedAt: row.created_at,
    accessStartsAt: row.access_starts_at,
    accessEndsAt: row.access_ends_at,
    grantedAt: row.granted_at,
    removedAt: row.removed_at,
    expiringInDays,
    buyerStatus: buyerFacingStatus(row.access_status, row.access_ends_at),
    unlockedCourses: courses,
  };
}

function makeOrderRef() {
  return `ORD-${Date.now().toString(36).toUpperCase()}${crypto
    .randomBytes(2)
    .toString("hex")
    .toUpperCase()}`;
}

function normalizeGoogleEmail(raw: unknown) {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase();
}

router.get("/courses", async (_req: Request, res: Response) => {
  try {
    const rows = await listActiveCourses();
    res.json({
      success: true,
      data: { courses: rows.map(serializeCourse), usdNgnRate: usdNgnRate() },
    });
  } catch (error) {
    console.error("List courses error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/courses/:courseId", async (req: Request, res: Response) => {
  try {
    const courseId = String(req.params.courseId || "");
    const row = await getCourse(courseId);
    if (!row) {
      res.status(404).json({ success: false, message: "Course not found" });
      return;
    }
    const unlocked = await unlockedCoursesFor(row);
    res.json({
      success: true,
      data: {
        course: serializeCourse(row),
        unlocks: unlocked.map((c) => ({ id: c.course_id, title: c.title })),
        usdNgnRate: usdNgnRate(),
      },
    });
  } catch (error) {
    console.error("Get course error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/previews", async (_req: Request, res: Response) => {
  try {
    const rows = await query<{
      preview_id: string;
      title: string;
      youtube_video_id: string;
      sort_order: number;
    }>(
      `select preview_id, title, youtube_video_id, sort_order
       from academy_preview_videos
       where active = true
         and youtube_video_id <> 'dQw4w9WgXcQ'
       order by sort_order asc, created_at asc`
    );
    res.json({
      success: true,
      data: {
        previews: rows.map((r) => ({
          id: r.preview_id,
          title: r.title,
          youtubeVideoId: r.youtube_video_id,
          embedUrl: `https://www.youtube.com/embed/${r.youtube_video_id}`,
        })),
      },
    });
  } catch (error) {
    console.error("List previews error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post(
  "/courses/:courseId/purchase",
  authenticateToken,
  authStrictLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const course = await getCourse(String(req.params.courseId || ""));
      if (!course) {
        res.status(404).json({ success: false, message: "Course not found" });
        return;
      }

      const googleEmail = normalizeGoogleEmail(req.body?.googleEmail);
      if (!googleEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(googleEmail)) {
        res.status(400).json({
          success: false,
          message: "Enter the Google account email you use for YouTube",
          field: "googleEmail",
        });
        return;
      }

      const isRenewal = Boolean(req.body?.isRenewal);
      await ensureUserWallets(req.user!.id);

      if (!isRenewal) {
        const active = await queryOne<{ purchase_id: string }>(
          `select purchase_id from purchases
           where user_id = $1
             and category = 'Courses'
             and product_id = $2
             and access_status in ('pending', 'granted')
             and (access_ends_at is null or access_ends_at > now())
           limit 1`,
          [req.user!.id, course.course_id]
        );
        if (active) {
          res.status(400).json({
            success: false,
            message: "You already have active or pending access to this course.",
          });
          return;
        }
      }

      if (course.currency !== "USD") {
        res.status(400).json({
          success: false,
          message: "This course is not priced in USD yet. Save the USD price in the admin catalogue first.",
        });
        return;
      }

      const requestedWallet = String(req.body?.walletCurrency || "USD").toUpperCase();
      if (requestedWallet !== "NGN" && requestedWallet !== "USD") {
        res.status(400).json({
          success: false,
          message: "Choose the NGN wallet or the USD wallet.",
          field: "walletCurrency",
        });
        return;
      }
      const walletCurrency = requestedWallet as "NGN" | "USD";

      if (isRenewal && (course.renewal_price == null || Number(course.renewal_price) <= 0)) {
        res.status(400).json({
          success: false,
          message: "A renewal price has not been set for this course yet.",
        });
        return;
      }

      const priceUsd =
        isRenewal && course.renewal_price != null
          ? Number(course.renewal_price)
          : Number(course.price);

      if (!(priceUsd > 0)) {
        res.status(400).json({
          success: false,
          message: "This course price is not available yet. Contact support.",
        });
        return;
      }

      const chargeAmount = walletCurrency === "NGN" ? ngnFromUsd(priceUsd) : priceUsd;
      const coverage = await purchaseCoverage(
        req.user!.id,
        walletCurrency,
        chargeAmount,
        usdNgnRate()
      );
      if (!coverage.ok) {
        res.status(400).json({
          success: false,
          message: "Insufficient wallet balance. Fund your NGN or USD wallet to buy this course.",
          data: {
            required: chargeAmount,
            available: coverage.available,
            currency: walletCurrency,
          },
        });
        return;
      }

      const reference = makeOrderRef();
      const accessEndsAt =
        course.access_type === "days" && course.access_days
          ? new Date(Date.now() + course.access_days * 24 * 60 * 60 * 1000)
          : null;

      let paidWith = "USD wallet";
      try {
        const paid = await debitPurchase({
          userId: req.user!.id,
          currency: walletCurrency,
          amount: chargeAmount,
          reference,
          rate: usdNgnRate(),
          provider: "wallet",
          description: `Academy: ${course.title}${isRenewal ? " (renewal)" : ""}`,
          metadata: {
            course_id: course.course_id,
            category: "Courses",
            is_renewal: isRenewal,
            price_usd: priceUsd,
            fx_rate: usdNgnRate(),
            wallet_currency: walletCurrency,
          },
        });
        paidWith = paid.paidWith;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not debit wallet";
        res.status(400).json({ success: false, message });
        return;
      }

      const unlocked = await unlockedCoursesFor(course);
      const plan =
        course.access_type === "lifetime"
          ? "Lifetime access"
          : `${course.access_days}-day access`;

      const purchase = await queryOne<CoursePurchaseRow>(
        `insert into purchases (
           user_id, category, product_id, title, badge, currency, amount, status,
           reference, access_url, link_label, link_host, plan, paid_with,
           access_ends_at, google_email, access_status, is_renewal, metadata
         ) values (
           $1, 'Courses', $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13,
           $14, $15, 'pending', $16, $17::jsonb
         )
         returning *`,
        [
          req.user!.id,
          course.course_id,
          course.title,
          course.badge,
          walletCurrency,
          chargeAmount,
          accessStatusToPurchaseStatus("pending"),
          reference,
          "",
          "YouTube playlist",
          "YouTube",
          plan,
          paidWith,
          accessEndsAt,
          googleEmail,
          isRenewal,
          JSON.stringify({
            course_id: course.course_id,
            unlocked_course_ids: unlocked.map((c) => c.course_id),
            wallet_tx_id: reference,
            price_usd: priceUsd,
            fx_rate: usdNgnRate(),
            wallet_currency: walletCurrency,
          }),
        ]
      );

      void sendAcademyAccessRequestEmail({
        buyerName: req.user!.name || "Buyer",
        buyerEmail: req.user!.email,
        googleEmail,
        courseTitle: course.title,
        unlocked: unlocked.map((c) => ({
          title: c.title,
          playlistUrl: playlistFor(c),
          videoIds: parseVideoIds(c.video_ids),
        })),
        reference,
        adminUrl: `${adminBase()}/academy?tab=access`,
      }).catch((err) => console.error("Academy SMM email failed:", err));

      const wallets = await ensureUserWallets(req.user!.id);
      safeNotify(
        notifyUser({
          userId: req.user!.id,
          kind: "courses",
          category: "Purchases",
          icon: "link",
          title: "Course payment received",
          body: `${course.title} is pending access. We will tell you when the link is ready.`,
          href: "/purchases",
        })
      );
      safeNotify(
        notifyAdmins({
          icon: "crown",
          title: "Course purchase pending",
          body: `${req.user!.name || "A buyer"} paid for ${course.title}.`,
          href: "/academy",
        })
      );

      res.status(201).json({
        success: true,
        message:
          "Payment received. Your course access is pending. We will email you when it is ready.",
        data: {
          purchase: serializePurchase(purchase!, unlocked),
          wallets: wallets.map(serializeWallet),
        },
      });
    } catch (error) {
      console.error("Purchase course error:", error);
      res.status(500).json({ success: false, message: "Something went wrong!" });
    }
  }
);

function academyTestEnabled() {
  const flag = (process.env.ACADEMY_TEST_PURCHASE || "").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") return false;
  return process.env.NODE_ENV !== "production" || flag === "1" || flag === "true";
}

router.post("/test-purchase", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!academyTestEnabled()) {
      res.status(404).json({ success: false, message: "Not found" });
      return;
    }
    const courseId = String(req.body?.courseId || "").trim();
    const course = courseId ? await getCourse(courseId) : (await listActiveCourses())[0];
    if (!course) {
      res.status(404).json({ success: false, message: "Course not found" });
      return;
    }
    const googleEmail =
      typeof req.body?.googleEmail === "string" && req.body.googleEmail.trim()
        ? req.body.googleEmail.trim().toLowerCase()
        : req.user!.email;
    const reference = makeOrderRef();
    const accessEndsAt =
      course.access_type === "days" && course.access_days
        ? new Date(Date.now() + course.access_days * 24 * 60 * 60 * 1000)
        : null;
    const unlocked = await unlockedCoursesFor(course);
    const grant = Boolean(req.body?.grant);
    const purchase = await queryOne<CoursePurchaseRow>(
      `insert into purchases (
         user_id, category, product_id, title, badge, currency, amount, status,
         reference, access_url, link_label, link_host, plan, paid_with,
         access_ends_at, google_email, access_status, granted_at, is_renewal, metadata
       ) values (
         $1, 'Courses', $2, $3, $4, 'USD', 0.01, $5,
         $6, $7, $8, $9, $10, 'Test',
         $11, $12, $13, $14, false, $15::jsonb
       )
       returning *`,
      [
        req.user!.id,
        course.course_id,
        course.title,
        course.badge,
        accessStatusToPurchaseStatus(grant ? "granted" : "pending"),
        reference,
        grant ? playlistFor(course) : "",
        "YouTube playlist",
        "YouTube",
        course.access_type === "lifetime" ? "Lifetime access" : `${course.access_days}-day access`,
        accessEndsAt,
        googleEmail,
        grant ? "granted" : "pending",
        grant ? new Date() : null,
        JSON.stringify({ course_id: course.course_id, test: true }),
      ]
    );
    safeNotify(
      notifyUser({
        userId: req.user!.id,
        kind: "courses",
        category: "Purchases",
        icon: "link",
        title: grant ? "Your course link is ready" : "Course payment received",
        body: grant
          ? `${course.title} is available in My Purchases.`
          : `${course.title} is pending access. We will tell you when the link is ready.`,
        href: "/purchases",
      })
    );
    res.status(201).json({
      success: true,
      message: grant ? "Test purchase is ready on My Purchases." : "Test purchase is waiting for access.",
      data: { purchase: serializePurchase(purchase!, unlocked) },
    });
  } catch (error) {
    console.error("Academy test purchase error:", error);
    res.status(500).json({ success: false, message: "Could not create the test purchase" });
  }
});

router.post("/test-grant", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    if (!academyTestEnabled()) {
      res.status(404).json({ success: false, message: "Not found" });
      return;
    }
    const purchaseId = String(req.body?.purchaseId || "").trim();
    const purchase = await queryOne<CoursePurchaseRow>(
      `select * from purchases
       where user_id = $1 and category = 'Courses'
         and ($2 = '' or purchase_id::text = $2)
         and access_status = 'pending'
       order by created_at desc
       limit 1`,
      [req.user!.id, purchaseId]
    );
    if (!purchase) {
      res.status(404).json({ success: false, message: "No pending course purchase to grant" });
      return;
    }
    const course = await getCourse(purchase.product_id);
    const updated = await queryOne<CoursePurchaseRow>(
      `update purchases set
         access_status = 'granted',
         status = $2,
         granted_at = now(),
         access_url = $3,
         updated_at = now()
       where purchase_id = $1
       returning *`,
      [purchase.purchase_id, accessStatusToPurchaseStatus("granted"), course ? playlistFor(course) : ""]
    );
    const unlocked = course ? await unlockedCoursesFor(course) : [];
    safeNotify(
      notifyUser({
        userId: req.user!.id,
        kind: "courses",
        category: "Purchases",
        icon: "link",
        title: "Your course link is ready",
        body: `${purchase.title} is available in My Purchases.`,
        href: "/purchases",
      })
    );
    res.json({
      success: true,
      message: "Test access granted. Open My Purchases.",
      data: { purchase: serializePurchase(updated!, unlocked) },
    });
  } catch (error) {
    console.error("Academy test grant error:", error);
    res.status(500).json({ success: false, message: "Could not grant the test purchase" });
  }
});

router.get("/purchases", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    await query(
      `update purchases
       set access_status = 'expired', status = 'Expired', updated_at = now()
       where user_id = $1
         and category = 'Courses'
         and access_status = 'granted'
         and access_ends_at is not null
         and access_ends_at <= now()`,
      [req.user!.id]
    );

    const rows = await query<CoursePurchaseRow>(
      `select * from purchases where user_id = $1 order by created_at desc`,
      [req.user!.id]
    );

    const courses = await listActiveCourses();
    const serialized = [];
    for (const row of rows) {
      if (row.category !== "Courses") {
        serialized.push(serializePurchase(row));
        continue;
      }
      const bought = courses.find((c) => c.course_id === row.product_id);
      const unlocked = bought ? await unlockedCoursesFor(bought) : [];
      serialized.push(serializePurchase(row, unlocked));
    }

    res.json({ success: true, data: { purchases: serialized } });
  } catch (error) {
    console.error("List purchases error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

/** Buyer-facing My courses view (courses only, with unlock + status). */
router.get("/my-courses", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    await query(
      `update purchases
       set access_status = 'expired', status = 'Expired', updated_at = now()
       where user_id = $1
         and category = 'Courses'
         and access_status = 'granted'
         and access_ends_at is not null
         and access_ends_at <= now()`,
      [req.user!.id]
    );

    const rows = await query<CoursePurchaseRow>(
      `select * from purchases
       where user_id = $1 and category = 'Courses'
       order by created_at desc`,
      [req.user!.id]
    );

    const courses = await listActiveCourses();
    const items = [];
    for (const row of rows) {
      const bought = courses.find((c) => c.course_id === row.product_id);
      const unlocked = bought ? await unlockedCoursesFor(bought) : [];
      items.push(serializePurchase(row, unlocked));
    }

    res.json({ success: true, data: { courses: items } });
  } catch (error) {
    console.error("My courses error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
