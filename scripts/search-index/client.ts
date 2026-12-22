/**
 * HTTP client for the Tantivy search service (`services/search/`), a
 * prototype. The service is reachable only on a private network and requires
 * a shared bearer token.
 */

import { z } from "zod";
import { USER_AGENT } from "@/server/http/user-agent";

export interface SearchIndexEntry {
  id: string;
  owner_kind: "feed" | "subscription" | "user";
  owner_id: string;
  text: string;
  published_or_fetched_at_us: number;
  updated_at_us: number;
}

interface SearchServiceQuery {
  query: string;
  feed_ids: string[];
  /** Feed id → lowest entry id the user may hold from it. */
  feed_floors: Record<string, string>;
  subscription_ids: string[];
  user_id: string | null;
  limit: number;
  offset?: number;
  strategy?: "auto" | "wand" | "filter_driven";
}

const searchResponseSchema = z.object({
  hits: z.array(z.object({ id: z.string(), score: z.number() })),
  strategy: z.string(),
  candidates: z.number(),
  accepted: z.number(),
  owner_docs: z.number(),
  rarest_term_docs: z.number(),
  micros: z.number(),
});
export type SearchServiceResponse = z.infer<typeof searchResponseSchema>;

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

  static fromEnv(): SearchServiceClient {
    const url = process.env.SEARCH_SERVICE_URL ?? "http://127.0.0.1:7700";
    const token = process.env.SEARCH_SERVICE_TOKEN;
    if (!token) throw new Error("SEARCH_SERVICE_TOKEN must be set");
    return new SearchServiceClient(url, token);
  }

  private async call<T>(path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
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

  status() {
    return this.call("/status", statusSchema);
  }

  /** Indexes `entries` (replacing earlier versions) and commits `payload` with them. */
  upsert(entries: SearchIndexEntry[], payload: string) {
    return this.call("/upsert", writeSchema, { entries, payload });
  }

  delete(ids: string[], payload: string) {
    return this.call("/delete", writeSchema, { ids, payload });
  }

  search(query: SearchServiceQuery) {
    return this.call("/search", searchResponseSchema, query);
  }
}
