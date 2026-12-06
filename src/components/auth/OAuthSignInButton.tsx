/**
 * Generic OAuth Sign-In Button Component
 *
 * Provides OAuth sign-in for any supported provider. Uses the auth.providers
 * query to check if the provider is enabled, and the provider-specific auth
 * URL endpoint to get the authorization URL.
 *
 * Every provider shares one outlined style. For Apple that's the "white with
 * outline" button its guidelines allow, so it doesn't outweigh the primary
 * "Sign in" button: https://developer.apple.com/design/human-interface-guidelines/sign-in-with-apple
 */

"use client";

import { useState } from "react";
import { trpc } from "@/lib/trpc/client";
import { STATIC_CONFIG_QUERY_OPTIONS } from "@/lib/trpc/query-client";
import { SpinnerIcon } from "@/components/ui/icons";
import { type OAuthProvider, providerNames, ProviderIcon, useFetchAuthUrl } from "./oauth-helpers";

interface OAuthSignInButtonProps {
  provider: OAuthProvider;
  label: string;
  onError: (error: string) => void;
  inviteToken?: string;
}

const buttonClassName =
  "ui-text-sm flex min-h-[44px] w-full items-center justify-center gap-3 rounded-md border border-edge-input bg-surface px-4 font-medium text-body transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-50";

export function OAuthSignInButton({
  provider,
  label,
  onError,
  inviteToken,
}: OAuthSignInButtonProps) {
  const [isLoading, setIsLoading] = useState(false);

  // Deploy-static config prefetched + hydrated by the auth layout — never refetch.
  const { data: providersData, isLoading: isProvidersLoading } = trpc.auth.providers.useQuery(
    undefined,
    STATIC_CONFIG_QUERY_OPTIONS
  );

  const fetchAuthUrl = useFetchAuthUrl(provider);

  const isEnabled = providersData?.providers.includes(provider) ?? false;

  const fail = (error: unknown) => {
    onError(
      (error instanceof Error && error.message) ||
        `Failed to start ${providerNames[provider]} sign-in`
    );
    setIsLoading(false);
  };

  const handleClick = async () => {
    if (isLoading) return;

    setIsLoading(true);
    try {
      // Like the password form, return to the page's `?redirect=` (read at click
      // time so the page can stay statically prerendered).
      const redirect = new URLSearchParams(window.location.search).get("redirect") ?? undefined;
      const { url } = await fetchAuthUrl({ inviteToken, redirect });
      window.location.href = url;
    } catch (error) {
      fail(error);
    }
  };

  if (isProvidersLoading || !isEnabled) {
    return null;
  }

  return (
    <button type="button" onClick={handleClick} disabled={isLoading} className={buttonClassName}>
      {isLoading ? (
        <SpinnerIcon className="h-5 w-5" />
      ) : (
        <ProviderIcon provider={provider} className="h-5 w-5" />
      )}
      {label}
    </button>
  );
}
