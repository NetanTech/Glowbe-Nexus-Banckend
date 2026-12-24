type SendResult = { sent: boolean; preview: boolean; provider?: string };

function maskPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 6) return "***";
  return `${digits.slice(0, 3)}***${digits.slice(-2)}`;
}

/** Normalize a Nigerian or international number to digits Termii can send to. */
export function normalizeSmsPhone(phone: string) {
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length === 11) digits = `234${digits.slice(1)}`;
  if (digits.length < 10 || digits.length > 15) return "";
  return digits;
}

function preview(to: string, message: string): SendResult {
  console.warn(`[sms:dev] SMS offline. to=${maskPhone(to)}`);
  if (process.env.NODE_ENV !== "production") {
    console.warn(`[sms:dev] ${message}`);
  }
  return { sent: false, preview: true, provider: "console" };
}

export async function sendSms(to: string, message: string): Promise<SendResult> {
  const phone = normalizeSmsPhone(to);
  const body = message.trim().slice(0, 320);
  if (!phone || !body) return { sent: false, preview: false };

  const apiKey = (process.env.TERMII_API_KEY || process.env.SMS_API_KEY || "").trim();
  const sender = (process.env.TERMII_SENDER_ID || process.env.SMS_SENDER_ID || "Glowbe").trim();
  if (!apiKey) return preview(phone, body);

  try {
    const response = await fetch("https://api.ng.termii.com/api/sms/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        to: phone,
        from: sender,
        sms: body,
        type: "plain",
        channel: "dnd",
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Termii ${response.status}: ${text.slice(0, 200)}`);
    }

    console.log(`[sms] sent via termii to=${maskPhone(phone)}`);
    return { sent: true, preview: false, provider: "termii" };
  } catch (error) {
    console.error("[sms] send failed:", error instanceof Error ? error.message : error);
    return preview(phone, body);
  }
}
