/**
 * Narration & AI Settings Content
 *
 * Narration first (everyone has it), then summaries, then the optional
 * provider API keys both can use.
 */

"use client";

import { trpc } from "@/lib/trpc/client";
import { AiProviderKeySettings, SummarizationSettings } from "@/components/settings/ApiKeySettings";
import { NarrationSettings } from "@/components/narration/NarrationSettings";

function ApiKeySettingsSections() {
  const preferencesQuery = trpc.users["me.preferences"].useQuery();
  const canConfigure = preferencesQuery.data?.canConfigureApiKeys ?? false;

  if (preferencesQuery.isLoading || !canConfigure) return null;

  return (
    <>
      <SummarizationSettings />
      <AiProviderKeySettings />
    </>
  );
}

export default function AiSettingsContent() {
  return (
    <div className="space-y-8">
      <NarrationSettings />

      {/* Only shown when the server can store API keys */}
      <ApiKeySettingsSections />
    </div>
  );
}
