/**
 * HTTP client for the search service (`native/search`), which is reachable
 * only on the private network and requires a shared bearer token.
 */

import { z } from "zod";
import { searchServiceConfig } from "@/server/config/env";
import { USER_AGENT } from "@/server/http/user-agent";

/** `EntryDoc` in `native/search/src/schema.rs`. */
export interface SearchIndexEntry {
  id: string;
  owner_kind: "feed" | "subscription" | "user";
  owner_id: string;
  /** HTML; the service extracts the text. */
  text: string;
  published_or_fetched_at_us: number;
  updated_at_us: number;
}

const statusSchema = z.object({
  num_docs: z.number(),
  num_segments: z.number(),
  payload: z.string().nullable(),
});

const writeSchema = z.object({ written: z.number(), micros: z.number() });

export class SearchServiceClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string
  ) {}

  private async call<T>(path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        "user-agent": USER_AGENT,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`search service ${path}: ${response.status} ${await response.text()}`);
    }
    return schema.parse(await response.json());
  }

  /** The index size and the payload of its last commit. */
  status() {
    return this.call("/status", statusSchema);
  }

  /** Indexes `entries`, replacing earlier versions, and commits `payload` with them. */
  upsert(entries: SearchIndexEntry[], payload: string) {
    return this.call("/upsert", writeSchema, { entries, payload });
  }

  /** Removes `ids` and commits `payload` with the deletion. */
  delete(ids: string[], payload: string) {
    return this.call("/delete", writeSchema, { ids, payload });
  }
}

/** The configured service's client, or null when search is off. */
export function getSearchServiceClient(): SearchServiceClient | null {
  const { url, token } = searchServiceConfig;
  return url && token ? new SearchServiceClient(url, token) : null;
}
