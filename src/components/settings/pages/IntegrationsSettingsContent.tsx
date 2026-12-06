/**
 * Integrations Settings Content
 *
 * Our own extension and app first, then other apps that use the account, from
 * the most broadly useful (RSS apps that sync everything) to the most
 * specialized (the Discord bot).
 */

"use client";

import { BookmarkletSettings } from "@/components/settings/BookmarkletSettings";
import { DiscordBotSettings } from "@/components/settings/DiscordBotSettings";
import { GoogleReaderApiSettings } from "@/components/settings/GoogleReaderApiSettings";
import { WallabagApiSettings } from "@/components/settings/WallabagApiSettings";
import { IntegrationsSettings } from "@/components/settings/IntegrationsSettings";
import { NativeAppSettings } from "@/components/settings/NativeAppSettings";

export default function IntegrationsSettingsContent() {
  return (
    <div className="space-y-8">
      <BookmarkletSettings />
      <NativeAppSettings />
      <GoogleReaderApiSettings />
      <WallabagApiSettings />
      <IntegrationsSettings />
      <DiscordBotSettings />
    </div>
  );
}
