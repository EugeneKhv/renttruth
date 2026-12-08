export type AccountDetails = {
  email: string;
  emailVerified: boolean;
  createdAt: string;
  role: "user" | "moderator" | "admin";
  twoFactorEnabled: boolean;
  sessions: { handle: string; browser: string; current: boolean; lastActivity: string }[];
};

type AuthResult = {
  ok: boolean;
  message: string;
  signedIn?: boolean;
  account?: AccountDetails;
  secondFactorRequired?: boolean;
  backupAllowed?: boolean;
  setupToken?: string;
  totp?: { uri: string; backupCodes: string[] };
};

export const sessionChangedEvent = "renttruth-session-changed";

export async function authRequest(operation: string, body: Record<string, string>): Promise<AuthResult> {
  try {
    const response = await fetch(`/api/auth/${operation}`, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (typeof result.message === "string") {
      return {
        ok: response.ok, message: result.message,
        signedIn: typeof result.signedIn === "boolean" ? result.signedIn : undefined,
        account: result.account,
        secondFactorRequired: result.secondFactorRequired === true,
        backupAllowed: result.backupAllowed === true,
        setupToken: typeof result.setupToken === "string" ? result.setupToken : undefined,
        totp: result.totp,
      };
    }
  } catch {
    // A network failure or intermediary error gets the same recovery prompt.
  }
  return { ok: false, message: "Something went wrong. Try again shortly." };
}
