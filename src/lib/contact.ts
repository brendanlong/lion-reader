/**
 * How users and site operators reach whoever runs this instance. These are
 * build args (fly.toml [build.args]), because the client shows them: Next
 * inlines `NEXT_PUBLIC_*` at build time, and the Dockerfile also sets them in
 * the runner so the esbuild-bundled worker and bot read the same values.
 * Each one may be unset ("" from the Dockerfile counts as unset).
 */

/** Shown in the app and sent in every outgoing request's User-Agent. */
export const CONTACT_EMAIL: string | undefined = process.env.NEXT_PUBLIC_CONTACT_EMAIL || undefined;

/**
 * An anonymous feedback form. The privacy policy discloses lionreader.com's
 * (Google Forms), so it lists the form only when one is set.
 */
export const FEEDBACK_FORM_URL: string | undefined =
  process.env.NEXT_PUBLIC_FEEDBACK_FORM_URL || undefined;

/**
 * The community Discord server. Defaults to Lion Reader's own, which suits a
 * self-hosted instance too: it's where the project's users talk. It must have
 * this instance's Discord bot in it, because Discord only lets users DM a bot
 * they share a server with, so it's how people without a server of their own
 * reach the bot (#1795).
 */
export const DISCORD_SERVER_URL: string =
  process.env.NEXT_PUBLIC_DISCORD_SERVER_URL || "https://discord.gg/5w4BYRVWXR";
