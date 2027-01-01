/**
 * Outgoing email: invites, password resets and task reminders. Mail goes through the SMTP
 * server named in SMTP_URL; without one, nothing is sent and the features that need email
 * don't show. Messages are plain text.
 */
import nodemailer, { type Transporter } from "nodemailer";
import { AppError } from "../lib/errors.js";
import type { Ctx } from "./context.js";

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** With SMTP_URL "memory:", which the tests use, mail is kept here in place of being sent. */
export const outbox: Mail[] = [];

let transport: { url: string; send: Transporter } | undefined;

export const mailEnabled = (ctx: Ctx): boolean => ctx.config.mail !== null;

/** Sends one message, or throws with the mail server's reason. */
export async function sendMail(ctx: Ctx, mail: Mail): Promise<void> {
  const config = ctx.config.mail;
  if (!config) throw new AppError(400, "no_email", "Email isn't set up on this server");
  // A subject is one line, whatever a name or title put into it holds.
  const message = { ...mail, subject: mail.subject.replace(/\s+/g, " ").trim() };
  if (config.url === "memory:") return void outbox.push(message);
  if (transport?.url !== config.url) {
    transport = { url: config.url, send: nodemailer.createTransport({ url: config.url, connectionTimeout: 10_000, socketTimeout: 20_000 }) };
  }
  await transport.send.sendMail({ from: config.from, ...message });
}

/** The end of every message: where it came from, so a surprised reader knows. */
export const signature = (ctx: Ctx) => `\n\n--\nProject Documents Library\n${ctx.config.baseUrl}\n`;
