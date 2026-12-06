/**
 * Newsletters Settings Page
 *
 * The addresses newsletters are sent to, then what to do with unwanted mail:
 * the spam toggle and blocked senders.
 */

"use client";

import { CopyButton } from "@/components/ui/copy-button";
import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc/client";
import { usePreferenceMutation } from "@/lib/hooks/usePreferenceMutation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { SettingsListContainer } from "@/components/settings/SettingsListContainer";
import { PlusIcon, EditIcon } from "@/components/ui/icons";
import BlockedSendersSettingsContent from "./BlockedSendersSettingsContent";
import { SwitchRow } from "@/components/ui/switch";
import { ClientLink } from "@/components/ui/client-link";
import { SettingsSection } from "@/components/settings/SettingsSection";
import type { SettingsSectionId } from "@/components/settings/settings-search";

const INGEST_ADDRESSES_SECTION_ID: SettingsSectionId = "ingest-addresses";

// ============================================================================
// Types
// ============================================================================

interface IngestAddress {
  id: string;
  token: string;
  email: string;
  label: string | null;
  createdAt: Date;
}

// ============================================================================
// Main Component
// ============================================================================

export default function EmailSettingsContent() {
  return (
    <div className="space-y-8">
      <IngestAddressesSection />

      <SpamPreferenceSection />

      <BlockedSendersSettingsContent />
    </div>
  );
}

// ============================================================================
// Ingest Addresses Section
// ============================================================================

export function IngestAddressesSection() {
  const [isCreating, setIsCreating] = useState(false);
  const [newLabel, setNewLabel] = useState("");

  const utils = trpc.useUtils();
  const addressesQuery = trpc.ingestAddresses.list.useQuery();

  const createMutation = trpc.ingestAddresses.create.useMutation({
    onSuccess: () => {
      setIsCreating(false);
      setNewLabel("");
      utils.ingestAddresses.list.invalidate();
      toast.success("Address created");
    },
    onError: (error) => {
      toast.error("Failed to create address", { description: error.message });
    },
  });

  const handleCreate = () => {
    createMutation.mutate({ label: newLabel.trim() || undefined });
  };

  const handleCancelCreate = () => {
    setIsCreating(false);
    setNewLabel("");
  };

  const addresses = addressesQuery.data?.items ?? [];
  // `null` is a plan with no limit; `undefined` is still loading.
  const maxAddresses = trpc.users["me.plan"].useQuery().data?.limits.maxIngestAddresses;
  const atLimit = typeof maxAddresses === "number" && addresses.length >= maxAddresses;

  if (addressesQuery.data?.enabled === false) {
    return (
      <SettingsSection id={INGEST_ADDRESSES_SECTION_ID} title="Newsletter Addresses">
        <p className="ui-text-sm text-muted">
          Email newsletters aren&apos;t set up on this server.
        </p>
      </SettingsSection>
    );
  }

  return (
    <section id={INGEST_ADDRESSES_SECTION_ID}>
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <h2 className="ui-text-lg text-body font-semibold">Newsletter Addresses</h2>
        {typeof maxAddresses === "number" && (
          <span className="ui-text-sm text-muted tabular-nums">
            {addresses.length} of {maxAddresses}
          </span>
        )}
      </div>
      <p className="ui-text-sm text-muted mb-4">
        Subscribe to newsletters with these addresses and they arrive as feeds, one per sender.
      </p>

      <SettingsListContainer
        items={addresses}
        isLoading={addressesQuery.isLoading}
        error={addressesQuery.error}
        errorMessage="Failed to load newsletter addresses. Please try again."
        skeletonCount={2}
        skeletonHeight="h-16"
        emptyState={
          isCreating ? (
            <></>
          ) : (
            <div className="p-6 text-center">
              <p className="ui-text-sm text-muted">
                No addresses yet. Create one to start receiving newsletters.
              </p>
            </div>
          )
        }
        renderItem={(address) => <IngestAddressRow key={address.id} address={address} />}
        footer={
          <>
            {/* Create Form */}
            {isCreating && (
              <div className="border-edge border-t p-4">
                <div className="space-y-4">
                  <Input
                    id="new-address-label"
                    label="Label (optional)"
                    placeholder="e.g., Tech newsletters, Personal"
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)}
                    disabled={createMutation.isPending}
                  />
                  <div className="flex gap-3">
                    <Button
                      variant="secondary"
                      onClick={handleCancelCreate}
                      disabled={createMutation.isPending}
                    >
                      Cancel
                    </Button>
                    <Button onClick={handleCreate} loading={createMutation.isPending}>
                      Create address
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* Create Button */}
            {atLimit && (
              <p className="ui-text-sm text-muted border-edge border-t p-4">
                That&apos;s every address your{" "}
                <ClientLink
                  href="/settings#plan"
                  className="text-accent hover:text-accent-hover font-medium"
                >
                  plan
                </ClientLink>{" "}
                includes.
              </p>
            )}

            {!isCreating && !atLimit && (
              <div className="border-edge border-t p-4">
                <Button variant="secondary" onClick={() => setIsCreating(true)}>
                  <PlusIcon className="mr-2 h-4 w-4" />
                  Create new address
                </Button>
              </div>
            )}
          </>
        }
      />
    </section>
  );
}

// ============================================================================
// Ingest Address Row
// ============================================================================

interface IngestAddressRowProps {
  address: IngestAddress;
}

function IngestAddressRow({ address }: IngestAddressRowProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editLabel, setEditLabel] = useState(address.label ?? "");
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const utils = trpc.useUtils();

  const updateMutation = trpc.ingestAddresses.update.useMutation({
    onSuccess: () => {
      setIsEditing(false);
      utils.ingestAddresses.list.invalidate();
      toast.success("Address updated");
    },
    onError: (error) => {
      toast.error("Failed to update address", { description: error.message });
    },
  });

  const deleteMutation = trpc.ingestAddresses.delete.useMutation({
    onSuccess: () => {
      setShowDeleteConfirm(false);
      utils.ingestAddresses.list.invalidate();
      toast.success("Address deleted");
    },
    onError: (error) => {
      toast.error("Failed to delete address", { description: error.message });
    },
  });

  const handleSaveLabel = () => {
    updateMutation.mutate({
      id: address.id,
      label: editLabel.trim() || null,
    });
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
    setEditLabel(address.label ?? "");
  };

  const handleDelete = () => {
    deleteMutation.mutate({ id: address.id });
  };

  return (
    <div className="p-4">
      {/* Delete Confirmation Dialog */}
      <Dialog
        isOpen={showDeleteConfirm}
        onClose={() => setShowDeleteConfirm(false)}
        title="Delete address"
        size="sm"
      >
        <DialogHeader>
          <DialogTitle>Delete address?</DialogTitle>
          <DialogDescription>
            Emails sent to <span className="font-medium">{address.email}</span> will be rejected.
            Newsletters you&apos;ve already received stay.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="secondary"
            onClick={() => setShowDeleteConfirm(false)}
            disabled={deleteMutation.isPending}
          >
            Cancel
          </Button>
          <Button variant="danger" onClick={handleDelete} loading={deleteMutation.isPending}>
            Delete
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Main Row Content */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          {/* Email Address */}
          <div className="flex items-center gap-2">
            <code className="control-outline ui-text-sm bg-surface-muted text-body rounded px-2 py-1 break-all">
              {address.email}
            </code>
            <CopyButton
              value={address.email}
              className="shrink-0 px-2 py-1"
              title="Copy email address"
            />
          </div>

          {/* Label */}
          {isEditing ? (
            <div className="mt-2 flex items-center gap-2">
              <Input
                id={`edit-label-${address.id}`}
                placeholder="Add a label"
                value={editLabel}
                onChange={(e) => setEditLabel(e.target.value)}
                disabled={updateMutation.isPending}
                className="max-w-xs"
              />
              <Button size="sm" onClick={handleSaveLabel} loading={updateMutation.isPending}>
                Save
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={handleCancelEdit}
                disabled={updateMutation.isPending}
              >
                Cancel
              </Button>
            </div>
          ) : (
            <div className="mt-1 flex items-center gap-2">
              {address.label ? (
                <span className="ui-text-sm text-muted">{address.label}</span>
              ) : (
                <span className="ui-text-sm text-faint">No label</span>
              )}
              <button
                type="button"
                onClick={() => setIsEditing(true)}
                className="text-faint hover:text-muted rounded p-0.5 transition-colors"
                title="Edit label"
              >
                <EditIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Created Date */}
          <p className="ui-text-xs text-faint mt-1">
            Created{" "}
            {new Date(address.createdAt).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            })}
          </p>
        </div>

        {/* Delete Button */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setShowDeleteConfirm(true)}
          className="text-danger hover:bg-danger-subtle hover:text-danger-hover"
        >
          Delete
        </Button>
      </div>
    </div>
  );
}

// ============================================================================
// Spam Preference Section
// ============================================================================

export function SpamPreferenceSection() {
  const preferencesQuery = trpc.users["me.preferences"].useQuery();
  const { update, isPending, pendingUpdate } = usePreferenceMutation();

  const showSpam = pendingUpdate?.showSpam ?? preferencesQuery.data?.showSpam ?? false;

  const handleToggle = () => {
    void update(
      { showSpam: !showSpam },
      { success: "Preference updated", error: "Failed to update preference" }
    );
  };

  return (
    <SettingsSection id="spam" title="Spam">
      <SwitchRow
        id="show-spam-label"
        label="Show spam entries"
        description="Show newsletter emails our email provider flagged as spam."
        checked={showSpam}
        onChange={handleToggle}
        disabled={preferencesQuery.isLoading || isPending}
      />
    </SettingsSection>
  );
}
