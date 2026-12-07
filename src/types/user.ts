export const PUBLIC_USER_FIELDS =
  "user_id, name, email, role, phone_number, profile_picture, email_verified, account_status, created_at, updated_at";

export type PublicUser = {
  user_id: string;
  name: string;
  email: string;
  role: string;
  phone_number: string | null;
  profile_picture: string | null;
  email_verified: boolean;
  account_status: string;
  created_at: string;
  updated_at: string;
};
