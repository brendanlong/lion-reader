/**
 * Security Settings Content
 *
 * How you sign in (password, linked accounts), then everything else that can
 * access the account: signed-in devices, authorized OAuth apps, and API tokens.
 */

"use client";

import { Suspense, useEffect, useMemo } from "react";
import { useSearchParams } from "next/navigation";
import { clientReplace } from "@/lib/navigation";
import { Alert } from "@/components/ui/alert";
import { type OAuthProvider, providerNames } from "@/components/auth/oauth-helpers";
import { LinkedAccounts } from "@/components/settings/LinkedAccounts";
import { PasswordSection } from "@/components/settings/PasswordSection";
import SessionsSettingsContent from "./SessionsSettingsContent";
import ConnectedAppsSettingsContent from "./ConnectedAppsSettingsContent";
import ApiTokensSettingsContent from "./ApiTokensSettingsContent";

function isOAuthProvider(provider: string): provider is OAuthProvider {
  return provider in providerNames;
}

/**
 * Handles OAuth link success/error messages from query params.
 * Wrapped in Suspense because useSearchParams requires it.
 */
function OAuthMessages() {
  const searchParams = useSearchParams();

  // Handle link success/error query params
  const linkedProvider = searchParams.get("linked");
  const linkError = searchParams.get("link_error");

  // Map error codes to user-friendly messages
  const linkErrorMessage = useMemo(() => {
    if (!linkError) return null;

    const errorMessages: Record<string, string> = {
      invalid_state: "Account linking failed. Please try again.",
      callback_failed: "Failed to complete account linking. Please try again.",
      provider_not_configured: "This provider is not available.",
      already_linked: "This account is already linked to another user.",
      provider_already_linked:
        "A different account from this provider is already linked. Unlink it first.",
      session_revoke_failed:
        "Signing out your other devices failed. Review them under Active Sessions below.",
    };

    return errorMessages[linkError] || "An error occurred while linking your account.";
  }, [linkError]);

  // Never echo the raw param back: only a provider we know about gets a message.
  const linkSuccessMessage = useMemo(() => {
    if (!linkedProvider || !isOAuthProvider(linkedProvider)) return null;
    return `${providerNames[linkedProvider]} account linked successfully!`;
  }, [linkedProvider]);

  // Clear query params after showing message
  useEffect(() => {
    if (linkedProvider || linkError) {
      const timeoutId = setTimeout(() => {
        clientReplace("/settings/security");
      }, 5000);
      return () => clearTimeout(timeoutId);
    }
  }, [linkedProvider, linkError]);

  if (!linkSuccessMessage && !linkErrorMessage) {
    return null;
  }

  return (
    <>
      {linkSuccessMessage && <Alert variant="success">{linkSuccessMessage}</Alert>}
      {linkErrorMessage && <Alert variant="error">{linkErrorMessage}</Alert>}
    </>
  );
}

export default function SecuritySettingsContent() {
  return (
    <div className="space-y-8">
      {/* Needs Suspense for useSearchParams */}
      <Suspense fallback={null}>
        <OAuthMessages />
      </Suspense>

      <PasswordSection />
      <LinkedAccounts />
      <SessionsSettingsContent />
      <ConnectedAppsSettingsContent />
      <ApiTokensSettingsContent />
    </div>
  );
}
