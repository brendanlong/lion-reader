/**
 * Discord bot process.
 *
 * This script runs the Discord bot that allows users to save articles
 * by reacting to messages with a configured emoji.
 *
 * Usage:
 *   pnpm discord-bot
 *
 * Environment variables:
 *   DISCORD_BOT_TOKEN - Bot token from Discord Developer Portal
 *   DISCORD_CLIENT_ID - Application client ID (same as OAuth)
 *   DISCORD_SAVE_EMOJI - Emoji to trigger saving (default: 🦁)
 *   DISCORD_BOT_HEARTBEAT_URL - Optional healthchecks.io check pinged while the
 *     bot is running; the monitor alerts if pings stop (dead/crash-looping bot)
 */

import { startDiscordBot } from "../src/server/discord/bot";
import { DISCORD_SAVE_EMOJI } from "../src/server/discord/config";
import { METRICS_PORTS } from "../src/server/metrics/server";
import { runProcess } from "../src/server/process";

/**
 * How often to ping the bot's healthchecks.io check: its `timeout` in
 * terraform/healthchecks.tf. Change them together.
 */
const DISCORD_BOT_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;

runProcess({
  name: "Discord bot",
  metricsPort: METRICS_PORTS.discordBot,
  details: { saveEmoji: DISCORD_SAVE_EMOJI },
  heartbeat: {
    url: process.env.DISCORD_BOT_HEARTBEAT_URL,
    intervalMs: DISCORD_BOT_HEARTBEAT_INTERVAL_MS,
  },
  start: startDiscordBot,
});
