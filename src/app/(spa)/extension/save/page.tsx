/**
 * Where extension versions before 1.1.0 start their sign-in
 * (`/extension/save?url=...&title=...&state=...`). Never save or mint a token
 * on this GET: any site can link a signed-in user here (#2210). It only sends
 * them on to /extension/connect with the same parameters, where the Connect
 * click saves the page and hands the old extension its token, so it loses
 * nothing.
 */

import { redirect } from "next/navigation";
import { extensionConnectPath } from "../connect/path";

interface PageProps {
  searchParams: Promise<{ url?: string; title?: string; state?: string }>;
}

export default async function LegacyExtensionSavePage({ searchParams }: PageProps) {
  redirect(extensionConnectPath(await searchParams));
}
