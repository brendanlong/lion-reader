/**
 * Where extension versions from before /extension/connect start their sign-in
 * (`/extension/save?url=...&title=...&state=...`). Never save or mint a token
 * on this GET: any site can link a signed-in user here (#2210). It only sends
 * them on to the connect page, keeping `state` so the old extension still
 * accepts the token. That extension doesn't retry the save, so the user saves
 * the page again.
 */

import { redirect } from "next/navigation";

interface PageProps {
  searchParams: Promise<{ state?: string }>;
}

export default async function LegacyExtensionSavePage({ searchParams }: PageProps) {
  const { state } = await searchParams;
  redirect(`/extension/connect${state ? `?state=${encodeURIComponent(state)}` : ""}`);
}
