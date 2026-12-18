import "server-only";

import { readFileSync } from "node:fs";
import { MailDeliveryError, readSmtpConfig, sendSmtp, type SmtpConfig } from "./smtp-client.ts";

export type AuthMail = {
  kind: "verification" | "password-reset";
  email: string;
  url: string;
};

export { MailDeliveryError };

// Test process: keep only the latest message for each flow, in memory. Links never enter logs.
const testMail = new Map<AuthMail["kind"], AuthMail>();

const subjects: Record<AuthMail["kind"], string> = {
  verification: "Confirm your RentInside email address",
  "password-reset": "Reset your RentInside password",
};
const intros: Record<AuthMail["kind"], string> = {
  verification: "Open this link to confirm your email address and finish creating your RentInside account:",
  "password-reset": "Open this link to choose a new RentInside password. It expires in 30 minutes:",
};

let smtp: { config: SmtpConfig } | undefined;

/** The SMTP settings from the environment, or undefined when they are missing or invalid (names of bad variables are logged once). */
function smtpConfiguration() {
  if (smtp) return smtp;
  const result = readSmtpConfig(process.env);
  if (!result.ok) {
    if (Object.keys(process.env).some(name => name.startsWith("RENTTRUTH_SMTP_"))) {
      console.warn("Authentication mail settings ignored", { variables: result.problems });
    }
    return undefined;
  }
  const { config } = result;
  try {
    if (config.caFile) config.ca = readFileSync(config.caFile);
  } catch {
    console.warn("Authentication mail settings ignored", { variables: ["RENTTRUTH_SMTP_CA_FILE"] });
    return undefined;
  }
  return smtp = { config };
}

/** Test settings can be injected only by the test process. */
export function resetAuthMailConfigurationForTests() {
  if (process.env.NODE_ENV === "test") smtp = undefined;
}

export function authMailTransport(): "test" | "smtp" | "none" {
  if (process.env.NODE_ENV === "test") return "test";
  return smtpConfiguration() ? "smtp" : "none";
}

export function requireAuthMailTransport() {
  if (authMailTransport() === "none") throw new Error("Authentication email transport is unavailable");
}

export async function sendAuthMail(message: AuthMail) {
  const transport = authMailTransport();
  if (transport === "none") throw new Error("Authentication email transport is unavailable");
  if (transport === "test") {
    testMail.set(message.kind, message);
    return;
  }
  try {
    await sendSmtp(smtpConfiguration()!.config, {
      to: message.email,
      subject: subjects[message.kind],
      text: `${intros[message.kind]}\n\n${message.url}\n\nIf you did not ask for this, you can ignore this message.\n`,
    });
  } catch (error) {
    // Only the kind and the reply code are logged: never the address, the link, the password or the server text.
    const failure = error instanceof MailDeliveryError ? error : new MailDeliveryError("connection");
    console.error("Authentication mail was not delivered", { kind: message.kind, reason: failure.kind, code: failure.code });
    throw failure;
  }
}

export function takeTestAuthMail(kind: AuthMail["kind"]) {
  if (process.env.NODE_ENV !== "test") throw new Error("Authentication email transport is unavailable");
  const message = testMail.get(kind);
  testMail.delete(kind);
  return message;
}
