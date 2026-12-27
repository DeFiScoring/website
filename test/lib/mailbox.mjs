// A mailbox for suites that need a mail to go out but are not about mail: the
// settings with which the Worker can send, and a fetch that keeps each message
// instead of sending it. Alert channels are confirmed with a code from such a
// message (worker/lib/channel-code.js, test/alert-channels.mjs).
import { generateKeyPairSync } from "node:crypto";

export const MAIL_SETTINGS = {
  GOOGLE_SA_EMAIL: "sender@example.test", GMAIL_SENDER: "alerts@example.test",
  GOOGLE_SA_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
};

/** A fetch that files Gmail messages (as MIME text) in `inbox` and hands every other request to `next`. */
export function mailFetch(inbox, next) {
  return async (raw, init) => {
    const url = new URL(String(raw?.url || raw));
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "synthetic", expires_in: 3600 });
    if (url.hostname !== "gmail.googleapis.com") return next(raw, init);
    inbox.push(Buffer.from(JSON.parse(init.body).raw, "base64url").toString("utf8"));
    return Response.json({ id: "synthetic" });
  };
}

/** The code in the newest message. */
export const newestCode = (inbox) => /Your code: (\d{8})/.exec(inbox[inbox.length - 1] || "")?.[1] ?? null;
