export const PUBLIC_USER_FIELDS =
  "user_id, name, email, role, phone_number, profile_picture, email_verified, account_status, totp_enabled, identity_country, bvn_last4, identity_submitted_at, display_currency, created_at, updated_at";

export type PublicUser = {
  user_id: string;
  name: string;
  email: string;
  role: string;
  phone_number: string | null;
  profile_picture: string | null;
  email_verified: boolean;
  account_status: string;
  totp_enabled: boolean;
  identity_country: string | null;
  bvn_last4: string | null;
  identity_submitted_at: string | null;
  display_currency: "NGN" | "USD";
  created_at: string;
  updated_at: string;
};
