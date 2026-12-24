// Load env before any other module reads process.env (import order is hoisted).
import "dotenv/config";

import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";

import { getJwtSecret } from "./config/jwt";
import { apiLimiter } from "./middleware/rateLimit";
import authRoutes from "./routes/auth";
import twofaRoutes from "./routes/twofa";
import userRoutes from "./routes/users";
import walletRoutes from "./routes/wallets";
import paymentRoutes, { flutterwaveWebhookHandler, paystackWebhookHandler } from "./routes/payments";
import moniepointRoutes, { moniepointWebhookHandler } from "./routes/moniepoint";
import academyRoutes from "./routes/academy";
import adminAcademyRoutes from "./routes/adminAcademy";
import adminUsersRoutes from "./routes/adminUsers";
import adminDashboardRoutes from "./routes/adminDashboard";
import mentorshipRoutes from "./routes/mentorship";
import investmentRoutes from "./routes/investments";
import supportRoutes from "./routes/support";
import adminSupportRoutes from "./routes/adminSupport";
import notificationRoutes from "./routes/notifications";
import fxRoutes from "./routes/fx";
import adminNotificationRoutes from "./routes/adminNotifications";
import payoutRoutes from "./routes/payouts";
import { isCloudinaryConfigured } from "./config/cloudinary";
import { startAcademyExpirySchedule } from "./jobs/scheduleAcademyExpiry";
import { startMaturityReminderSchedule } from "./jobs/scheduleMaturityReminders";

// Fail fast if JWT_SECRET is missing
getJwtSecret();

const app = express();

app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS ?? 1));

const PORT = process.env.PORT || 3003;

// ====================
// Middleware
// ====================
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
  })
);

const normalizeOrigin = (value: string) => value.trim().replace(/\/+$/, "");

const defaultAllowedOrigins = [
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:3002",
  "https://stagging.glowbenexus.com",
  "https://staging.glowbenexus.com",
  "https://glowbenexus.com",
  "https://www.glowbenexus.com",
];

const envOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => normalizeOrigin(o))
  .filter(Boolean);

const frontendOrigin = process.env.FRONTEND_URL
  ? normalizeOrigin(process.env.FRONTEND_URL)
  : "";

const allowedOrigins = Array.from(
  new Set([
    ...defaultAllowedOrigins.map(normalizeOrigin),
    ...envOrigins,
    ...(frontendOrigin ? [frontendOrigin] : []),
  ])
);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);

      const normalized = normalizeOrigin(origin);
      if (allowedOrigins.includes(normalized)) return callback(null, true);

      if (process.env.NODE_ENV !== "production" && normalized.includes("localhost")) {
        return callback(null, true);
      }

      console.warn("[CORS] Blocked origin:", origin);
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Cache-Control",
      "Pragma",
      "Expires",
      "X-Requested-With",
      "Accept",
      "Origin",
    ],
    optionsSuccessStatus: 204,
  })
);

morgan.token("remote-addr", (req) => {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.length) return xf.split(",")[0].trim();
  return req.socket?.remoteAddress || "-";
});

app.use(
  morgan("combined", {
    skip: (req) => {
      const path = req.path || "";
      return path === "/health" || path === "/";
    },
  })
);

// Provider webhooks need the raw body for signature verification.
app.post(
  "/api/payments/paystack/webhook",
  express.raw({ type: "application/json" }),
  paystackWebhookHandler
);
app.post(
  "/api/payments/moniepoint/webhook",
  express.raw({ type: "application/json" }),
  moniepointWebhookHandler
);
app.post("/api/payments/flutterwave/webhook", express.json({ limit: "2mb" }), flutterwaveWebhookHandler);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));
app.use("/api", apiLimiter);

// ====================
// Health check
// ====================
app.get("/health", (_req, res) => {
  res.json({
    status: "OK",
    message: "Glowbe Nexus Backend is running!",
    timestamp: new Date().toISOString(),
    cloudinary: isCloudinaryConfigured(),
  });
});

// ====================
// Root
// ====================
app.get("/", (_req, res) => {
  res.json({
    message: "Welcome to Glowbe Nexus API",
    version: "1.0.0",
    endpoints: {
      health: "/health",
      auth: "/api/auth",
      twofa: "/api/auth/2fa",
      users: "/api/users",
      wallets: "/api/wallets",
      payments: "/api/payments",
      academy: "/api/academy",
      adminAcademy: "/api/admin/academy",
      adminUsers: "/api/admin/users",
      adminDashboard: "/api/admin/dashboard",
      mentorship: "/api/mentorship",
      investments: "/api/investments",
      support: "/api/support",
      adminSupport: "/api/admin/support",
      fx: "/api/fx",
      notifications: "/api/notifications",
      adminNotifications: "/api/admin/notifications",
    },
  });
});

// ====================
// API Routes
// ====================
app.use("/api/auth/2fa", twofaRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/wallets", walletRoutes);
app.use("/api/payments/moniepoint", moniepointRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/academy", academyRoutes);
app.use("/api/admin/academy", adminAcademyRoutes);
app.use("/api/admin/users", adminUsersRoutes);
app.use("/api/admin/dashboard", adminDashboardRoutes);
app.use("/api/mentorship", mentorshipRoutes);
app.use("/api/investments", investmentRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/admin/support", adminSupportRoutes);
app.use("/api/fx", fxRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/admin/notifications", adminNotificationRoutes);
app.use("/api/payout-accounts", payoutRoutes);

// ====================
// Global error handler
// ====================
app.use(
  (
    err: any,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    console.error(err.stack);
    res.status(500).json({
      success: false,
      message: "Something went wrong!",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
);

// ====================
// 404 handler - MUST BE LAST
// ====================
app.use((_req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

// ====================
// Local server only
// ====================
app.listen(PORT, () => {
  console.log(`Glowbe Nexus Backend running on port ${PORT}`);
  console.log(`Cloudinary: ${isCloudinaryConfigured() ? "configured" : "missing"}`);
  startAcademyExpirySchedule();
  startMaturityReminderSchedule();
});

export default app;
