type SendResult = { queued: boolean; preview: boolean; provider?: string };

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
    const errors: string[] = [];

    for (const attempt of [
      () => this.sendWithResend(to, subject, html, text),
      () => this.sendWithZeptoHttp(to, subject, html, text),
      () => this.sendWithSmtp(to, subject, html, text),
    ]) {
      try {
        const result = await attempt();
        if (result) return result;
      } catch (error) {
        errors.push((error as Error).message || "unknown error");
      }
    }

    if (errors.length) console.error("[email] password-changed failed:", errors.join(" | "));
    return this.preview(to, "password-changed");
  }
}

export const emailService = new EmailService();
