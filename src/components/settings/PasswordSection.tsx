"use client";

import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc/client";
import { passwordLengthError } from "@/lib/password";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsSection } from "@/components/settings/SettingsSection";

export function PasswordSection() {
  const linkedAccountsQuery = trpc.users["me.linkedAccounts"].useQuery();
  const hasPassword = linkedAccountsQuery.data?.hasPassword ?? true;

  if (linkedAccountsQuery.isLoading) {
    return (
      <SettingsSection id="password" title="Password">
        <div className="bg-fill-muted h-32 animate-pulse rounded" />
      </SettingsSection>
    );
  }

  return (
    <PasswordForm
      mode={hasPassword ? "change" : "set"}
      onSuccess={() => linkedAccountsQuery.refetch()}
    />
  );
}

function PasswordForm({ mode, onSuccess }: { mode: "set" | "change"; onSuccess: () => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [errors, setErrors] = useState<{
    currentPassword?: string;
    newPassword?: string;
    confirmPassword?: string;
  }>({});

  const isSetMode = mode === "set";

  const setPasswordMutation = trpc.users["me.setPassword"].useMutation({
    onSuccess: () => {
      toast.success("Password set successfully");
      setNewPassword("");
      setConfirmPassword("");
      setErrors({});
      onSuccess();
    },
    onError: (error) => {
      toast.error("Failed to set password", { description: error.message });
    },
  });

  const changePasswordMutation = trpc.users["me.changePassword"].useMutation({
    onSuccess: () => {
      toast.success("Password changed successfully");
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setErrors({});
    },
    onError: (error) => {
      if (error.message.includes("Current password is incorrect")) {
        setErrors({ currentPassword: "Current password is incorrect" });
      } else {
        toast.error("Failed to change password", { description: error.message });
      }
    },
  });

  const mutation = isSetMode ? setPasswordMutation : changePasswordMutation;

  const validateForm = (): boolean => {
    const newErrors: typeof errors = {};

    if (!isSetMode && !currentPassword) {
      newErrors.currentPassword = "Current password is required";
    }

    const label = isSetMode ? "Password" : "New password";
    const newPasswordError = newPassword
      ? passwordLengthError(newPassword, label)
      : `${label} is required`;
    if (newPasswordError) {
      newErrors.newPassword = newPasswordError;
    }

    if (!confirmPassword) {
      newErrors.confirmPassword = `Please confirm your ${isSetMode ? "" : "new "}password`;
    } else if (newPassword !== confirmPassword) {
      newErrors.confirmPassword = "Passwords do not match";
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    if (!validateForm()) {
      return;
    }

    if (isSetMode) {
      setPasswordMutation.mutate({ newPassword });
    } else {
      changePasswordMutation.mutate({ currentPassword, newPassword });
    }
  };

  return (
    <SettingsSection
      id="password"
      title={isSetMode ? "Set Password" : "Change Password"}
      description={
        isSetMode ? "Set a password to also sign in with your email address." : undefined
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {!isSetMode && (
          <Input
            id="current-password"
            type="password"
            label="Current password"
            placeholder="Enter your current password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            error={errors.currentPassword}
            autoComplete="current-password"
            disabled={mutation.isPending}
          />
        )}

        <Input
          id="new-password"
          type="password"
          label={isSetMode ? "Password" : "New password"}
          placeholder={isSetMode ? "Enter a password" : "Enter your new password"}
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          error={errors.newPassword}
          autoComplete="new-password"
          disabled={mutation.isPending}
        />

        <Input
          id="confirm-password"
          type="password"
          label={isSetMode ? "Confirm password" : "Confirm new password"}
          placeholder={isSetMode ? "Confirm your password" : "Confirm your new password"}
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          error={errors.confirmPassword}
          autoComplete="new-password"
          disabled={mutation.isPending}
        />

        <div className="pt-2">
          <Button type="submit" loading={mutation.isPending}>
            {isSetMode ? "Set password" : "Change password"}
          </Button>
        </div>
      </form>
    </SettingsSection>
  );
}
