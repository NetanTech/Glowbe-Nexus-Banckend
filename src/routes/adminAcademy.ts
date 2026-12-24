import express, { Response } from "express";
import { pool, query, queryOne } from "../config/database";
import { authenticateToken, AuthRequest, requireAdmin } from "../middleware/auth";
import {
  accessStatusToPurchaseStatus,
  activeViewerCountForCourse,
  getCourse,
  listExpiredPendingRemoval,
  listPendingAccess,
  parseFeatures,
  parseVideoIds,
  playlistFor,
  unlockedCoursesFor,
  usdNgnRate,
  type AcademyCourseRow,
  type CoursePurchaseRow,
} from "../services/academyAccessService";
import {
  sendAcademyCourseReadyEmail,
} from "../services/emailService";
import { emailAllowed, notifyUser, safeNotify } from "../services/notificationService";

const router = express.Router();

function frontendBase() {
  return (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
}

function serializeAdminCourse(row: AcademyCourseRow, activeViewers: number) {
  return {
    id: row.course_id,
    title: row.title,
    level: row.level,
    levelRank: row.level_rank,
    description: row.description,
    features: parseFeatures(row.features),
    badge: row.badge,
    imageUrl: row.image_url,
    price: Number(row.price),
    renewalPrice: row.renewal_price != null ? Number(row.renewal_price) : null,
    currency: row.currency,
    accessType: row.access_type,
    accessDays: row.access_days,
    youtubePlaylistUrl: playlistFor(row),
    videoIds: parseVideoIds(row.video_ids),
    linkLabel: row.link_label,
    linkHost: row.link_host,
    active: row.active,
    sortOrder: row.sort_order,
    activeViewers,
    viewerWarning: activeViewers >= 40,
  };
}

async function serializeQueueItem(row: CoursePurchaseRow) {
  const bought = await getCourse(row.product_id);
  const unlocked = bought ? await unlockedCoursesFor(bought) : [];
  return {
    purchaseId: row.purchase_id,
    reference: row.reference,
    buyerName: row.buyer_name || "",
    buyerEmail: row.buyer_email || "",
    googleEmail: row.google_email,
    courseId: row.product_id,
    courseTitle: row.title,
    unlockedCourses: unlocked.map((c) => ({
      id: c.course_id,
      title: c.title,
      playlistUrl: playlistFor(c),
      videoIds: parseVideoIds(c.video_ids),
    })),
    amount: Number(row.amount),
    currency: row.currency,
    isRenewal: Boolean(row.is_renewal),
    accessStatus: row.access_status,
    paidAt: row.created_at,
    expiresAt: row.access_ends_at,
    grantedAt: row.granted_at,
    removedAt: row.removed_at,
  };
}

router.use(authenticateToken, requireAdmin);

router.get("/courses", async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await query<AcademyCourseRow>(
      `select * from academy_courses order by coalesce(level_rank, sort_order) asc, title asc`
    );
    const courses = [];
    for (const row of rows) {
      const viewers = await activeViewerCountForCourse(row.course_id);
      courses.push(serializeAdminCourse(row, viewers));
    }
    res.json({ success: true, data: { courses, usdNgnRate: usdNgnRate() } });
  } catch (error) {
    console.error("Admin list courses error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.patch("/courses/:courseId", async (req: AuthRequest, res: Response) => {
  try {
    const existing = await queryOne<AcademyCourseRow>(
      `select * from academy_courses where course_id = $1`,
      [req.params.courseId]
    );
    if (!existing) {
      res.status(404).json({ success: false, message: "Course not found" });
      return;
    }

    const body = req.body || {};
    const videoIds = Array.isArray(body.videoIds)
      ? body.videoIds.map(String).map((id) => id.trim()).filter(Boolean)
      : parseVideoIds(body.videoIds ?? existing.video_ids);

    const price =
      body.price == null || body.price === "" ? null : Number(body.price);
    if (price != null && (!Number.isFinite(price) || price <= 0)) {
      res.status(400).json({ success: false, message: "Enter a USD price greater than 0." });
      return;
    }

    const hasRenewal = Object.prototype.hasOwnProperty.call(body, "renewalPrice");
    let renewalPrice: number | null = null;
    if (hasRenewal && body.renewalPrice != null && body.renewalPrice !== "") {
      renewalPrice = Number(body.renewalPrice);
      if (!Number.isFinite(renewalPrice) || renewalPrice <= 0) {
        res.status(400).json({
          success: false,
          message: "Renewal price must be a USD amount greater than 0, or left blank.",
        });
        return;
      }
    }

    const playlist =
      typeof body.youtubePlaylistUrl === "string" ? body.youtubePlaylistUrl.trim() : null;

    const row = await queryOne<AcademyCourseRow>(
      `update academy_courses set
         price = coalesce($1, price),
         currency = 'USD',
         renewal_price = case when $2::boolean then $3 else renewal_price end,
         youtube_playlist_url = coalesce($4, youtube_playlist_url),
         video_ids = $5::jsonb,
         access_url = case
           when $4 is null or $4 = '' then access_url
           else $4
         end,
         link_host = 'YouTube',
         link_label = 'YouTube playlist',
         updated_at = now()
       where course_id = $6
       returning *`,
      [
        price,
        hasRenewal,
        renewalPrice,
        playlist,
        JSON.stringify(videoIds),
        req.params.courseId,
      ]
    );

    const viewers = await activeViewerCountForCourse(row!.course_id);
    res.json({ success: true, data: { course: serializeAdminCourse(row!, viewers) } });
  } catch (error) {
    console.error("Admin update course error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/access/pending", async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await listPendingAccess();
    const items = [];
    for (const row of rows) items.push(await serializeQueueItem(row));
    res.json({ success: true, data: { items } });
  } catch (error) {
    console.error("Admin pending access error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/access/expired", async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await listExpiredPendingRemoval();
    const items = [];
    for (const row of rows) items.push(await serializeQueueItem(row));
    res.json({ success: true, data: { items } });
  } catch (error) {
    console.error("Admin expired access error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/access/:purchaseId/grant", async (req: AuthRequest, res: Response) => {
  try {
    const purchase = await queryOne<CoursePurchaseRow>(
      `select p.*, u.name as buyer_name, u.email as buyer_email
       from purchases p
       join users u on u.user_id = p.user_id
       where p.purchase_id = $1 and p.category = 'Courses'`,
      [req.params.purchaseId]
    );
    if (!purchase) {
      res.status(404).json({ success: false, message: "Purchase not found" });
      return;
    }
    if (purchase.access_status !== "pending" && purchase.access_status !== "expired") {
      // allow re-grant from expired for support, or pending only
    }
    if (purchase.access_status === "removed") {
      res.status(400).json({ success: false, message: "Purchase was removed. Create a new grant instead." });
      return;
    }

    const updated = await queryOne<CoursePurchaseRow>(
      `update purchases set
         access_status = 'granted',
         status = $1,
         granted_at = now(),
         removed_at = null,
         access_url = $2,
         updated_at = now()
       where purchase_id = $3
       returning *`,
      [
        accessStatusToPurchaseStatus("granted"),
        playlistFor((await getCourse(purchase.product_id)) || ({ youtube_playlist_url: "", access_url: "" } as AcademyCourseRow)),
        purchase.purchase_id,
      ]
    );

    const bought = await getCourse(purchase.product_id);
    const unlocked = bought ? await unlockedCoursesFor(bought) : [];
    const buyerEmail = purchase.buyer_email || "";
    if (buyerEmail && (await emailAllowed(purchase.user_id, "courses"))) {
      void sendAcademyCourseReadyEmail({
        to: buyerEmail,
        buyerName: purchase.buyer_name || "there",
        googleEmail: purchase.google_email || buyerEmail,
        courses: unlocked.map((c) => ({
          title: c.title,
          playlistUrl: playlistFor(c),
        })),
        myCoursesUrl: `${frontendBase()}/purchases`,
      }).catch((err) => console.error("Course ready email failed:", err));
    }

    safeNotify(
      notifyUser({
        userId: purchase.user_id,
        kind: "courses",
        category: "Purchases",
        icon: "link",
        title: "Your course link is ready",
        body: `${purchase.title} is available in My Purchases.`,
        href: "/purchases",
        skipEmail: true,
      })
    );

    res.json({
      success: true,
      message: "Marked as granted",
      data: { item: await serializeQueueItem({ ...updated!, buyer_name: purchase.buyer_name, buyer_email: purchase.buyer_email }) },
    });
  } catch (error) {
    console.error("Admin grant access error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/access/:purchaseId/remove", async (req: AuthRequest, res: Response) => {
  try {
    const purchase = await queryOne<CoursePurchaseRow>(
      `select p.*, u.name as buyer_name, u.email as buyer_email
       from purchases p
       join users u on u.user_id = p.user_id
       where p.purchase_id = $1 and p.category = 'Courses'`,
      [req.params.purchaseId]
    );
    if (!purchase) {
      res.status(404).json({ success: false, message: "Purchase not found" });
      return;
    }

    const updated = await queryOne<CoursePurchaseRow>(
      `update purchases set
         access_status = 'removed',
         status = $1,
         removed_at = now(),
         updated_at = now()
       where purchase_id = $2
       returning *`,
      [accessStatusToPurchaseStatus("removed"), purchase.purchase_id]
    );

    res.json({
      success: true,
      message: "Marked as removed",
      data: {
        item: await serializeQueueItem({
          ...updated!,
          buyer_name: purchase.buyer_name,
          buyer_email: purchase.buyer_email,
        }),
      },
    });
  } catch (error) {
    console.error("Admin remove access error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

/** Manual grant / extend for support. */
router.post("/access/manual", async (req: AuthRequest, res: Response) => {
  try {
    const email =
      typeof req.body?.buyerEmail === "string" ? req.body.buyerEmail.trim().toLowerCase() : "";
    const googleEmail =
      typeof req.body?.googleEmail === "string"
        ? req.body.googleEmail.trim().toLowerCase()
        : email;
    const courseId = typeof req.body?.courseId === "string" ? req.body.courseId : "";
    const days = Number(req.body?.accessDays);
    if (!email || !courseId) {
      res.status(400).json({ success: false, message: "buyerEmail and courseId are required" });
      return;
    }

    const user = await queryOne<{ user_id: string; name: string; email: string }>(
      `select user_id, name, email from users where email = $1`,
      [email]
    );
    if (!user) {
      res.status(404).json({ success: false, message: "Buyer not found" });
      return;
    }
    const course = await getCourse(courseId);
    if (!course) {
      res.status(404).json({ success: false, message: "Course not found" });
      return;
    }

    const accessEndsAt =
      course.access_type === "lifetime"
        ? null
        : new Date(
            Date.now() +
              (Number.isFinite(days) && days > 0 ? days : course.access_days || 180) *
                24 *
                60 *
                60 *
                1000
          );

    const reference = `MAN-${Date.now().toString(36).toUpperCase()}`;
    const purchase = await queryOne<CoursePurchaseRow>(
      `insert into purchases (
         user_id, category, product_id, title, badge, currency, amount, status,
         reference, access_url, link_label, link_host, plan, paid_with,
         access_ends_at, google_email, access_status, granted_at, is_renewal, metadata
       ) values (
         $1, 'Courses', $2, $3, $4, $5, $6, $7,
         $8, $9, 'YouTube playlist', 'YouTube', $10, 'Manual grant',
         $11, $12, 'granted', now(), false, $13::jsonb
       )
       returning *`,
      [
        user.user_id,
        course.course_id,
        course.title,
        course.badge,
        "USD",
        course.currency === "USD" ? Math.max(Number(course.price) || 0.01, 0.01) : 0.01,
        accessStatusToPurchaseStatus("granted"),
        reference,
        playlistFor(course),
        course.access_type === "lifetime" ? "Lifetime access" : `${course.access_days}-day access`,
        accessEndsAt,
        googleEmail,
        JSON.stringify({ manual: true, by: req.user!.email }),
      ]
    );

    res.status(201).json({
      success: true,
      data: {
        item: await serializeQueueItem({
          ...purchase!,
          buyer_name: user.name,
          buyer_email: user.email,
        }),
      },
    });
  } catch (error) {
    console.error("Admin manual grant error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/buyers.csv", async (req: AuthRequest, res: Response) => {
  try {
    const courseId = typeof req.query.courseId === "string" ? req.query.courseId : "";
    const rows = await query<CoursePurchaseRow & { buyer_name: string; buyer_email: string }>(
      `select p.*, u.name as buyer_name, u.email as buyer_email
       from purchases p
       join users u on u.user_id = p.user_id
       where p.category = 'Courses'
         and ($1 = '' or p.product_id = $1)
       order by p.created_at desc`,
      [courseId]
    );

    const header =
      "purchase_id,reference,buyer_name,buyer_email,google_email,course,access_status,paid_at,expires_at,granted_at,removed_at";
    const lines = rows.map((r) =>
      [
        r.purchase_id,
        r.reference,
        r.buyer_name,
        r.buyer_email,
        r.google_email || "",
        r.title,
        r.access_status || "",
        r.created_at,
        r.access_ends_at || "",
        r.granted_at || "",
        r.removed_at || "",
      ]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(",")
    );

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="academy-buyers.csv"');
    res.send([header, ...lines].join("\n"));
  } catch (error) {
    console.error("Admin buyers csv error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

async function ensureAcademySettingsTable() {
  await query(
    `create table if not exists public.academy_settings (
       key text primary key,
       value text not null default '',
       updated_at timestamptz not null default now()
     )`
  );
}

router.get("/settings", async (_req: AuthRequest, res: Response) => {
  try {
    await ensureAcademySettingsTable();
    const row = await queryOne<{ value: string }>(
      `select value from academy_settings where key = 'smm_email'`
    );
    const dbEmail = (row?.value || "").trim();
    const envEmail = (process.env.ACADEMY_SMM_EMAIL || "").trim();
    res.json({
      success: true,
      data: {
        smmEmail: dbEmail || envEmail,
        smmEmailFrom: dbEmail ? "admin" : envEmail ? "env" : "unset",
      },
    });
  } catch (error) {
    console.error("Admin academy settings error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.patch("/settings", async (req: AuthRequest, res: Response) => {
  try {
    await ensureAcademySettingsTable();
    const smmEmail =
      typeof req.body?.smmEmail === "string" ? req.body.smmEmail.trim().toLowerCase() : "";
    if (smmEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smmEmail)) {
      res.status(400).json({
        success: false,
        message: "Enter a valid email for the social media manager.",
      });
      return;
    }

    await query(
      `insert into academy_settings (key, value, updated_at)
       values ('smm_email', $1, now())
       on conflict (key) do update
         set value = excluded.value, updated_at = now()`,
      [smmEmail]
    );

    const envEmail = (process.env.ACADEMY_SMM_EMAIL || "").trim();
    res.json({
      success: true,
      data: {
        smmEmail: smmEmail || envEmail,
        smmEmailFrom: smmEmail ? "admin" : envEmail ? "env" : "unset",
      },
    });
  } catch (error) {
    console.error("Admin academy settings update error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.put("/previews", async (req: AuthRequest, res: Response) => {
  const raw = Array.isArray(req.body?.previews) ? req.body.previews : null;
  if (!raw) {
    res.status(400).json({ success: false, message: "previews array is required" });
    return;
  }

  const parsed: {
    id: string | null;
    title: string;
    youtubeVideoId: string;
    sortOrder: number;
    active: boolean;
  }[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i] || {};
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const youtubeVideoId =
      typeof item.youtubeVideoId === "string" ? item.youtubeVideoId.trim() : "";
    if (!title || !/^[\w-]{6,32}$/.test(youtubeVideoId)) {
      res.status(400).json({
        success: false,
        message: "Each preview needs a title and a YouTube video ID.",
      });
      return;
    }
    parsed.push({
      id: typeof item.id === "string" && item.id ? item.id : null,
      title,
      youtubeVideoId,
      sortOrder: Number.isFinite(Number(item.sortOrder)) ? Number(item.sortOrder) : i + 1,
      active: item.active !== false,
    });
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const keep: string[] = [];
    for (const item of parsed) {
      if (item.id) {
        const updated = await client.query<{ preview_id: string }>(
          `update academy_preview_videos
             set title = $1, youtube_video_id = $2, sort_order = $3, active = $4, updated_at = now()
           where preview_id = $5
           returning preview_id`,
          [item.title, item.youtubeVideoId, item.sortOrder, item.active, item.id]
        );
        if (updated.rows[0]) {
          keep.push(updated.rows[0].preview_id);
          continue;
        }
      }
      const inserted = await client.query<{ preview_id: string }>(
        `insert into academy_preview_videos (title, youtube_video_id, sort_order, active)
         values ($1, $2, $3, $4)
         returning preview_id`,
        [item.title, item.youtubeVideoId, item.sortOrder, item.active]
      );
      keep.push(inserted.rows[0].preview_id);
    }

    if (keep.length) {
      await client.query(`delete from academy_preview_videos where not (preview_id = any($1::uuid[]))`, [
        keep,
      ]);
    } else {
      await client.query(`delete from academy_preview_videos`);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    console.error("Admin save previews error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
    return;
  } finally {
    client.release();
  }

  try {
    const rows = await query<{
      preview_id: string;
      title: string;
      youtube_video_id: string;
      sort_order: number;
      active: boolean;
    }>(`select * from academy_preview_videos order by sort_order asc, created_at asc`);
    res.json({
      success: true,
      data: {
        previews: rows.map((r) => ({
          id: r.preview_id,
          title: r.title,
          youtubeVideoId: r.youtube_video_id,
          sortOrder: r.sort_order,
          active: r.active,
        })),
      },
    });
  } catch (error) {
    console.error("Admin save previews readback error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.get("/previews", async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await query<{
      preview_id: string;
      title: string;
      youtube_video_id: string;
      sort_order: number;
      active: boolean;
    }>(`select * from academy_preview_videos order by sort_order asc`);
    res.json({
      success: true,
      data: {
        previews: rows.map((r) => ({
          id: r.preview_id,
          title: r.title,
          youtubeVideoId: r.youtube_video_id,
          sortOrder: r.sort_order,
          active: r.active,
        })),
      },
    });
  } catch (error) {
    console.error("Admin previews error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
