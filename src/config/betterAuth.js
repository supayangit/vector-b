import { betterAuth } from "better-auth";
import { getPool } from "./pg.js";
import { authSchemaOptions } from "./authSchemaOptions.js";
import { recordActivity } from "../services/admin/activity.service.js";
import { sendEmail } from "./mailer.js";
import {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  BETTER_AUTH_SECRET,
  BETTER_AUTH_URL,
  FRONTEND_URL,
} from "./env.js";

let authInstance = null;

// Lazy singleton, initialized after the API has connected to its databases.
export const getAuth = () => {
  if (authInstance) return authInstance;

  authInstance = betterAuth({
    database: getPool(),

    secret: BETTER_AUTH_SECRET,
    baseURL: BETTER_AUTH_URL,
    trustedOrigins: [...new Set([FRONTEND_URL, 'https://vectornow.site', 'https://www.vectornow.site'].filter(Boolean))],
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: {
              ...user,
              billing: user.billing ?? {
                tier: 'free',
                stripeCustomerId: null,
                stripeSubscriptionId: null,
                subscriptionStatus: null,
                currentPeriodEnd: null,
                cancelAtPeriodEnd: false,
              },
            },
          }),
          after: async (user) => {
            try {
              await recordActivity({
                actorId: user.id,
                actorType: 'user',
                action: 'user_registered',
                entityType: 'user',
                entityId: user.id,
                metadata: { email: user.email, name: user.name },
              })
            } catch (error) {
              console.error('[UserRegistrationTracker] Failed to record user_registered activity:', error?.message)
            }
          },
        },
      },
    },

    ...authSchemaOptions,
    advanced: {
      ...authSchemaOptions.advanced,
      defaultCookieAttributes: {
        sameSite: "none",
        secure: true,
        httpOnly: true,
      },
      ipAddress: {
        ipAddressHeaders: ["x-forwarded-for"],
        // better-auth expects IP addresses / CIDR ranges â€” the symbolic names
        // ("loopback", "linklocal", "uniquelocal") are silently rejected and
        // logged as invalid at runtime. These are their CIDR equivalents.
        trustedProxies: [
          "127.0.0.0/8",
          "::1",
          "10.0.0.0/8",
          "172.16.0.0/12",
          "192.168.0.0/16",
          "169.254.0.0/16",
          "fc00::/7",
          "fe80::/10",
        ],
      },
    },

    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      sendResetPassword: async ({ user, url }) => {
        const resetUrl = new URL(url);
        resetUrl.searchParams.set("callbackURL", `${FRONTEND_URL}/?passwordReset=true`);

        await sendEmail({
          to: user.email,
          subject: "Reset your VECTOR password",
          text: [
            `Hello ${user.name || "there"},`,
            "",
            "We received a request to reset your password for your VECTOR account.",
            "",
            "If you did not request a password reset, please ignore this email.",
            "",
            `Reset your password here: ${resetUrl.toString()}`,
          ].join("\n"),
        });
      },
      onPasswordReset: async ({ user }) => {
        console.log(`Password reset completed for ${user.email}`);

        await sendEmail({
          to: user.email,
          subject: "Your VECTOR password has been reset",
          text: [
            `Hello ${user.name || "there"},`,
            "",
            "Your password has been successfully reset for your VECTOR account.",
            "",
            "If you did not perform this action, please secure your account or contact our support team immediately.",
          ].join("\n"),
        });
      },
    },

    emailVerification: {
      sendVerificationEmail: async ({ user, url }) => {
        const verificationUrl = new URL(url);
        verificationUrl.searchParams.set("callbackURL", `${FRONTEND_URL}/?verified=true`);

        await sendEmail({
          to: user.email,
          subject: "Verify your VECTOR account",
          text: [
            `Hello ${user.name || "there"},`,
            "",
            "Please verify your VECTOR account using the link below:",
            "",
            verificationUrl.toString(),
          ].join("\n"),
        });
      },
    },

    socialProviders: {
      google: {
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_CLIENT_SECRET,
      },
    },
  });

  return authInstance;
};

