/**
 * Objects an entry keeps in storage (its images): their keys, and their
 * deletion with the entry or account they belong to.
 *
 * A user's entry keeps its objects under {@link entryObjectsPrefix}, inside its
 * owner's {@link userObjectsPrefix}, so deleting either is deleting a prefix:
 * a `delete_stored_objects` job enqueued in the transaction that deletes the
 * entry or user, so it can't be lost to a crash and is retried until storage
 * confirms it. A feed's entry has none: anyone can publish a feed, so its
 * images stay inline until per-feed limits exist (#2188). Objects stored for
 * an entry whose save then fails stay until its owner's account is deleted;
 * nobody has their URLs.
 */

import { describeImage, type DescribedImage } from "@lion-reader/sanitizer";
import type { DbOrTx } from "@/server/db";
import { createJobs, DELETION_JOB_ENTRIES } from "@/server/jobs/queue";
import {
  deleteObjectsWithPrefix,
  getPublicObjectUrl,
  isStorageAvailable,
  uploadObject,
} from "@/server/storage/s3";

export function userObjectsPrefix(userId: string): string {
  return `uploads/${userId}/`;
}

export function entryObjectsPrefix(userId: string, entryId: string): string {
  return `${userObjectsPrefix(userId)}${entryId}/`;
}

/**
 * What follows a user's prefix in a key we store: `<entryId>/<sha256><.ext>`.
 * Strict, so a key matched from a URL can't climb out of the prefix.
 */
const STORED_OBJECT_PATH = /^[0-9a-f-]{36}\/[0-9a-f]{64}(?:\.[a-z0-9]{1,8})?$/;

/** The public URL every one of the user's stored objects' URLs starts with. */
export function userObjectsPublicUrl(userId: string): string | null {
  return getPublicObjectUrl(userObjectsPrefix(userId));
}

/**
 * The key of the user's stored object that `url` is the public URL of, with
 * its path under {@link userObjectsPrefix}, or null if `url` is anything else
 * (including another user's object) or storage has no public URL.
 */
export function userStoredObjectKey(
  userId: string,
  url: string
): { key: string; path: string } | null {
  const prefix = userObjectsPrefix(userId);
  const base = userObjectsPublicUrl(userId);
  if (base === null || !url.startsWith(base)) return null;
  const path = url.slice(base.length);
  return STORED_OBJECT_PATH.test(path) ? { key: `${prefix}${path}`, path } : null;
}

/**
 * Stores an image under an entry's objects prefix, returning its public URL,
 * or null if its bytes aren't a raster image we store, whatever its source
 * said it was. Its name and content type come from the bytes
 * (`describeImage`): the image's hash, so storing it for the entry again (a
 * retry) is one object. The entry's id in the prefix keeps the URL
 * unguessable, since the bucket is public, and lets deleting the entry delete
 * its images.
 */
export async function storeEntryImage(objectsPrefix: string, data: Buffer): Promise<string | null> {
  const image = describeImage(data);
  if (image === null) return null;
  return uploadEntryImage(objectsPrefix, { ...image, data });
}

/**
 * Uploads an image `describeImage` named — the write-time pass names the
 * images it moves out of HTML with it too — returning its public URL.
 */
export async function uploadEntryImage(
  objectsPrefix: string,
  image: DescribedImage & { data: Buffer }
): Promise<string> {
  const key = `${objectsPrefix}${image.name}`;
  await uploadObject(key, image.data, image.contentType);
  const url = getPublicObjectUrl(key);
  if (url === null) throw new Error("Object storage has no public URL");
  return url;
}

/**
 * Queues the deletion of the prefixes' objects, in `executor`'s transaction:
 * pass the one deleting their owners.
 */
export async function enqueueStoredObjectsDeletion(
  executor: DbOrTx,
  prefixes: string[]
): Promise<void> {
  if (!isStorageAvailable()) return;
  const payloads = [];
  for (let i = 0; i < prefixes.length; i += DELETION_JOB_ENTRIES) {
    payloads.push({ prefixes: prefixes.slice(i, i + DELETION_JOB_ENTRIES) });
  }
  await createJobs("delete_stored_objects", payloads, executor);
}

/**
 * Deletes the prefixes' objects (idempotent), returning how many. Throws when
 * storage refuses or isn't configured (the job exists because it was), so the
 * job retries.
 */
export async function deleteStoredObjects(prefixes: string[]): Promise<number> {
  let deleted = 0;
  for (const prefix of prefixes) {
    deleted += await deleteObjectsWithPrefix("public", prefix);
  }
  return deleted;
}
