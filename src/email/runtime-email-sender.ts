import nodemailer from "nodemailer";
import { Resend } from "resend";
import type { EmailSender, SendVerificationCodeInput } from "./email-sender.js";
import type { EmailSettings } from "./email-settings.js";
import { renderVerificationEmail } from "./verification-template.js";

const disabledEmailSender: EmailSender = {
  async sendVerificationCode() {
    throw new Error("email verification sender is not configured");
  },
};

export class RuntimeEmailSender implements EmailSender {
  private cached: { signature: string; sender: EmailSender } | undefined;

  constructor(
    private readonly settingsSource: {
      loadEffective(): Promise<EmailSettings>;
    },
  ) {}

  async sendVerificationCode(input: SendVerificationCodeInput): Promise<void> {
    const settings = await this.settingsSource.loadEffective();
    const signature = JSON.stringify(settings);
    if (this.cached?.signature !== signature) {
      this.cached = { signature, sender: buildEmailSender(settings) };
    }
    await this.cached.sender.sendVerificationCode(input);
  }
}

export function buildEmailSender(settings: EmailSettings): EmailSender {
  if (
    settings.provider === "resend" &&
    settings.resend.apiKey &&
    settings.resend.from
  ) {
    const resend = new Resend(settings.resend.apiKey);
    const { from } = settings.resend;
    return {
      async sendVerificationCode(input) {
        const { subject, text, html } = renderVerificationEmail(input);
        const nowBucket = Math.floor(Date.now() / 60_000);
        const { error } = await resend.emails.send(
          { from, to: [input.to], subject, text, html },
          {
            idempotencyKey: `email-verify/${input.interactionUid}/${nowBucket}`,
          },
        );
        if (error)
          throw new Error(`resend email send failed: ${error.message}`);
      },
    };
  }
  if (
    settings.provider === "smtp" &&
    settings.smtp.host &&
    settings.smtp.port &&
    settings.smtp.from
  ) {
    const { host, port, secure, user, password, from } = settings.smtp;
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: secure ?? false,
      auth: user && password ? { user, pass: password } : undefined,
    });
    return {
      async sendVerificationCode(input) {
        const { subject, text, html } = renderVerificationEmail(input);
        await transporter.sendMail({ from, to: input.to, subject, text, html });
      },
    };
  }
  return disabledEmailSender;
}
