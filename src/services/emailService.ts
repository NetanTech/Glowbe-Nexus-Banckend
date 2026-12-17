import { queryOne } from "../config/database";

type SendResult = { queued: boolean; preview: boolean; provider?: string };

function esc(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function resolveAcademySmmEmail() {
  try {
    const row = await queryOne<{ value: string }>(
      `select value from academy_settings where key = 'smm_email'`
    );
    const fromAdmin = (row?.value || "").trim();
    if (fromAdmin) return fromAdmin;
  } catch (error) {
    console.warn("[email] academy_settings unavailable", error);
  }
  return (process.env.ACADEMY_SMM_EMAIL || "").trim();
}

function isDev() {
  return process.env.NODE_ENV !== "production";
}

function fromParts() {
  return {
    name: process.env.EMAIL_FROM_NAME || "Glowbe Nexus",
    email:
      process.env.EMAIL_FROM ||
      process.env.EMAIL_FROM_ADDRESS ||
      "noreply@glowbenexus.com",
  };
}

function otpCopy(otp: string, purpose: "verify" | "reset") {
  const action =
    purpose === "verify" ? "verify your Glowbe Nexus account" : "reset your Glowbe Nexus password";
  return {
    subject:
      purpose === "verify"
        ? "Verify your Glowbe Nexus account"
        : "Reset your Glowbe Nexus password",
    text: `Your code is ${otp}. Use it to ${action}. It expires in 10 minutes.\n\nIf you didn't request this, you can ignore this email.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1B2430">
        <h1 style="font-size:20px;margin:0 0 12px">Your Glowbe Nexus code</h1>
        <p style="margin:0 0 16px;color:#475467">Use this code to ${action}. It expires in 10 minutes.</p>
        <p style="font-size:32px;letter-spacing:8px;font-weight:700;margin:0 0 16px">${otp}</p>
        <p style="margin:0;color:#8B93A1;font-size:12px">If you didn't request this, you can ignore this email.</p>
      </div>
    `,
  };
}

class EmailService {
  private smtpTransporter: import("nodemailer").Transporter | null | undefined;

  private zeptoToken() {
    const raw =
      process.env.ZEPTOMAIL_API_KEY ||
      process.env.ZEPTOMAIL_PASS ||
      process.env.SMTP_PASS ||
      "";
    return raw.trim();
  }

  private bareZeptoToken() {
    return this.zeptoToken().replace(/^Zoho-enczapikey\s+/i, "").trim();
  }

  private async sendWithResend(to: string, subject: string, html: string, text: string): Promise<SendResult | null> {
    const key = process.env.RESEND_API_KEY?.trim();
    if (!key) return null;

    const from = fromParts();
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: `${from.name} <${process.env.RESEND_FROM || from.email}>`,
        to: [to],
        subject,
        html,
        text,
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Resend ${response.status}: ${body.slice(0, 200)}`);
    }

    return { queued: true, preview: false, provider: "resend" };
  }

  private async sendWithZeptoHttp(to: string, subject: string, html: string, text: string): Promise<SendResult | null> {
    const token = this.zeptoToken();
    if (!token) return null;

    const auth = token.startsWith("Zoho-enczapikey") ? token : `Zoho-enczapikey ${token}`;
    const from = fromParts();
    const base = (process.env.ZEPTOMAIL_API_BASE || "https://api.zeptomail.com").replace(/\/+$/, "");

    const response = await fetch(`${base}/v1.1/email`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: auth,
      },
      body: JSON.stringify({
        from: { address: from.email, name: from.name },
        to: [{ email_address: { address: to } }],
        subject,
        htmlbody: html,
        textbody: text,
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`ZeptoMail HTTP ${response.status}: ${body.slice(0, 200)}`);
    }

    return { queued: true, preview: false, provider: "zeptomail-http" };
  }

  private async getSmtpTransporter() {
    if (this.smtpTransporter !== undefined) return this.smtpTransporter;

    const nodemailer = await import("nodemailer");
    const host = process.env.ZEPTOMAIL_HOST || process.env.SMTP_HOST;
    const user = process.env.ZEPTOMAIL_USER || process.env.SMTP_USER || "emailapikey";
    const pass = this.bareZeptoToken();
    const port = Number(process.env.ZEPTOMAIL_PORT || process.env.SMTP_PORT || 465);

    if (!host || !pass) {
      this.smtpTransporter = null;
      return null;
    }

    this.smtpTransporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      tls: { rejectUnauthorized: false },
    });

    return this.smtpTransporter;
  }

  private async sendWithSmtp(to: string, subject: string, html: string, text: string): Promise<SendResult | null> {
    const transporter = await this.getSmtpTransporter();
    if (!transporter) return null;

    const from = fromParts();
    await transporter.sendMail({
      from: `${from.name} <${from.email}>`,
      to,
      subject,
      text,
      html,
    });

    return { queued: true, preview: false, provider: "smtp" };
  }

  private preview(to: string, purpose: string, otp?: string): SendResult {
    const line = otp
      ? `[email:dev] Email offline. purpose=${purpose} to=${to} code=${otp}`
      : `[email:dev] Email offline. purpose=${purpose} to=${to}`;
    console.warn(line);
    return { queued: false, preview: true, provider: "console" };
  }

  async sendOtpEmail(to: string, otp: string, purpose: "verify" | "reset"): Promise<SendResult> {
    const { subject, text, html } = otpCopy(otp, purpose);
    const errors: string[] = [];

    for (const attempt of [
      () => this.sendWithResend(to, subject, html, text),
      () => this.sendWithZeptoHttp(to, subject, html, text),
      () => this.sendWithSmtp(to, subject, html, text),
    ]) {
      try {
        const result = await attempt();
        if (result) {
          console.log(`[email] sent via ${result.provider} purpose=${purpose} to=${to}`);
          return result;
        }
      } catch (error) {
        errors.push((error as Error).message || "unknown error");
      }
    }

    if (errors.length) {
      console.error("[email] all providers failed:", errors.join(" | "));
    } else {
      console.error("[email] no email provider configured (set RESEND_API_KEY or ZEPTOMAIL_API_KEY)");
    }

    return this.preview(to, purpose, isDev() ? otp : undefined);
  }

  async sendPasswordChangedEmail(to: string): Promise<SendResult> {
    const subject = "Your Glowbe Nexus password was changed";
    const text =
      "Your Glowbe Nexus password was just changed and you've been signed out on your other devices.\n\n" +
      "If this wasn't you, reset your password straight away and contact support@glowbenexus.com.";
    const html = `<p>${text.replace(/\n/g, "<br/>")}</p>`;
    return this.sendMail(to, subject, html, text, "password-changed");
  }

  async sendMail(
    to: string,
    subject: string,
    html: string,
    text: string,
    purpose: string
  ): Promise<SendResult> {
    const errors: string[] = [];

    for (const attempt of [
      () => this.sendWithResend(to, subject, html, text),
      () => this.sendWithZeptoHttp(to, subject, html, text),
      () => this.sendWithSmtp(to, subject, html, text),
    ]) {
      try {
        const result = await attempt();
        if (result) {
          console.log(`[email] sent via ${result.provider} purpose=${purpose} to=${to}`);
          return result;
        }
      } catch (error) {
        errors.push((error as Error).message || "unknown error");
      }
    }

    if (errors.length) console.error(`[email] ${purpose} failed:`, errors.join(" | "));
    return this.preview(to, purpose);
  }
}

export const emailService = new EmailService();

function wrapHtml(title: string, bodyHtml: string) {
  return `
    <div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1B2430">
      <h1 style="font-size:20px;margin:0 0 12px">${title}</h1>
      ${bodyHtml}
      <p style="margin:24px 0 0;color:#8B93A1;font-size:12px">Glowbe Nexus Academy</p>
    </div>
  `;
}

export async function sendAcademyAccessRequestEmail(params: {
  buyerName: string;
  buyerEmail: string;
  googleEmail: string;
  courseTitle: string;
  unlocked: { title: string; playlistUrl: string; videoIds: string[] }[];
  reference: string;
  adminUrl: string;
}) {
  const to = await resolveAcademySmmEmail();
  if (!to) {
    console.warn("[email] Academy manager email is not set; skipping access-request email");
    return { queued: false, preview: true, provider: "skipped" as const };
  }
  const blocks = params.unlocked
    .map((c) => {
      const ids = c.videoIds.length ? c.videoIds.join(", ") : "not set yet (add them in the admin catalogue)";
      const playlist = c.playlistUrl || "not set yet";
      return `- ${c.title}\n  Playlist: ${playlist}\n  Video IDs: ${ids}`;
    })
    .join("\n");
  const subject = `New Academy access request: ${params.courseTitle}`;
  const text =
    `Buyer: ${params.buyerName} <${params.buyerEmail}>\n` +
    `Google email for YouTube: ${params.googleEmail}\n` +
    `Purchased: ${params.courseTitle}\n` +
    `Unlocks:\n${blocks}\n` +
    `Reference: ${params.reference}\n` +
    `Admin queue: ${params.adminUrl}\n\n` +
    `Add this Google email to every private video listed above in YouTube Studio, then mark as granted.`;
  const html = wrapHtml(
    "New Academy access request",
    `<p><strong>Buyer:</strong> ${esc(params.buyerName)} &lt;${esc(params.buyerEmail)}&gt;</p>
     <p><strong>Google email:</strong> ${esc(params.googleEmail)}</p>
     <p><strong>Purchased:</strong> ${esc(params.courseTitle)}</p>
     <ul>${params.unlocked
       .map((c) => {
         const ids = c.videoIds.length
           ? esc(c.videoIds.join(", "))
           : "not set yet (add them in the admin catalogue)";
         const playlist = c.playlistUrl
           ? `<a href="${esc(c.playlistUrl)}">${esc(c.playlistUrl)}</a>`
           : "not set yet";
         return `<li><strong>${esc(c.title)}</strong><br/>Playlist: ${playlist}<br/>Video IDs: ${ids}</li>`;
       })
       .join("")}</ul>
     <p><strong>Reference:</strong> ${esc(params.reference)}</p>
     <p><a href="${esc(params.adminUrl)}">Open admin queue</a></p>`
  );
  return emailService.sendMail(to, subject, html, text, "academy-access-request");
}

export async function sendAcademyCourseReadyEmail(params: {
  to: string;
  buyerName: string;
  googleEmail: string;
  courses: { title: string; playlistUrl: string }[];
  myCoursesUrl: string;
}) {
  const lines = params.courses
    .map((c) => `- ${c.title}: ${c.playlistUrl || "(playlist pending)"}`)
    .join("\n");
  const subject = "Your Glowbe Nexus course is ready";
  const text =
    `Hi ${params.buyerName},\n\n` +
    `Your course access is ready. Sign in to YouTube with ${params.googleEmail}, then open your playlist(s):\n\n` +
    `${lines}\n\n` +
    `Track status anytime: ${params.myCoursesUrl}\n\n` +
    `Private videos only work when you are signed in with that exact Google account.`;
  const html = wrapHtml(
    "Your course is ready",
    `<p>Hi ${params.buyerName},</p>
     <p>Your course access is ready. Sign in to YouTube with <strong>${params.googleEmail}</strong>, then open:</p>
     <ul>${params.courses
       .map(
         (c) =>
           `<li><strong>${esc(c.title)}</strong>${
             c.playlistUrl ? `: <a href="${esc(c.playlistUrl)}">Open playlist</a>` : ""
           }</li>`
       )
       .join("")}</ul>
     <p><a href="${esc(params.myCoursesUrl)}">My Purchases</a></p>
     <p style="color:#667085;font-size:13px">Private videos only work when you are signed in with that exact Google account.</p>`
  );
  return emailService.sendMail(params.to, subject, html, text, "academy-course-ready");
}

export async function sendAcademyRenewalOfferEmail(params: {
  to: string;
  buyerName: string;
  courseTitle: string;
  renewalPriceUsd: number;
  expiresAt: string;
  renewUrl: string;
}) {
  const subject = `Renew ${params.courseTitle} at a discount`;
  const text =
    `Hi ${params.buyerName},\n\n` +
    `Your access to ${params.courseTitle} ends on ${params.expiresAt}.\n` +
    `Renew for $${params.renewalPriceUsd} USD: ${params.renewUrl}\n`;
  const html = wrapHtml(
    "Renewal offer",
    `<p>Hi ${params.buyerName},</p>
     <p>Your access to <strong>${params.courseTitle}</strong> ends on <strong>${params.expiresAt}</strong>.</p>
     <p>Renew for <strong>$${params.renewalPriceUsd} USD</strong>.</p>
     <p><a href="${params.renewUrl}">Renew now</a></p>`
  );
  return emailService.sendMail(params.to, subject, html, text, "academy-renewal-offer");
}

export async function sendAcademyAccessEndedEmail(params: {
  to: string;
  buyerName: string;
  courseTitle: string;
  renewUrl: string;
}) {
  const subject = `Your ${params.courseTitle} access has ended`;
  const text =
    `Hi ${params.buyerName},\n\n` +
    `Your access to ${params.courseTitle} has ended. Renew here: ${params.renewUrl}\n`;
  const html = wrapHtml(
    "Access ended",
    `<p>Hi ${params.buyerName},</p>
     <p>Your access to <strong>${params.courseTitle}</strong> has ended.</p>
     <p><a href="${params.renewUrl}">Renew access</a></p>`
  );
  return emailService.sendMail(params.to, subject, html, text, "academy-access-ended");
}

export async function sendAcademyRemoveAccessDigestEmail(params: {
  items: {
    buyerName: string;
    googleEmail: string;
    courseTitle: string;
    unlockedTitles: string[];
    videoIds: string[];
    playlists: string[];
    expiresAt: string | null;
  }[];
  adminUrl: string;
}) {
  const to = await resolveAcademySmmEmail();
  if (!to || params.items.length === 0) {
    if (!to && params.items.length > 0) {
      console.warn("[email] Academy manager email is not set; skipping remove-access digest");
    }
    return { queued: false, preview: true, provider: "skipped" as const };
  }
  const subject = `Academy: remove YouTube access (${params.items.length})`;
  const text =
    params.items
      .map((i) => {
        const ids = i.videoIds.length ? i.videoIds.join(", ") : "not set";
        return (
          `- ${i.buyerName} <${i.googleEmail}> bought ${i.courseTitle}\n` +
          `  Unlocks: ${i.unlockedTitles.join(", ") || i.courseTitle}\n` +
          `  Video IDs: ${ids}\n` +
          `  Ended: ${i.expiresAt || "n/a"}`
        );
      })
      .join("\n") + `\n\nAdmin: ${params.adminUrl}`;
  const html = wrapHtml(
    "Remove expired YouTube access",
    `<p>${params.items.length} purchase(s) need YouTube access removed.</p>
     <ul>${params.items
       .map((i) => {
         const ids = i.videoIds.length ? esc(i.videoIds.join(", ")) : "not set";
         return `<li><strong>${esc(i.buyerName)}</strong> &lt;${esc(i.googleEmail)}&gt; · ${esc(
           i.courseTitle
         )}<br/>Unlocks: ${esc(i.unlockedTitles.join(", ") || i.courseTitle)}<br/>Video IDs: ${ids}<br/>Ended: ${esc(
           i.expiresAt || "n/a"
         )}</li>`;
       })
       .join("")}</ul>
     <p><a href="${esc(params.adminUrl)}">Open expired queue</a></p>`
  );
  return emailService.sendMail(to, subject, html, text, "academy-remove-digest");
}
