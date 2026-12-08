import "server-only";

export type AuthMail = {
  kind: "verification" | "password-reset";
  email: string;
  url: string;
};

// Keep only the latest test message for each flow. Links never enter logs.
const testMail = new Map<AuthMail["kind"], AuthMail>();

export function requireAuthMailTransport() {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("Authentication email transport is unavailable");
  }
}

export async function sendAuthMail(message: AuthMail) {
  requireAuthMailTransport();
  testMail.set(message.kind, message);
}

export function takeTestAuthMail(kind: AuthMail["kind"]) {
  requireAuthMailTransport();
  const message = testMail.get(kind);
  testMail.delete(kind);
  return message;
}
