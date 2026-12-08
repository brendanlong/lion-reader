import { usageLimitsConfig } from "@/server/config/env";

/**
 * The image bytes one converted document (a `.docx`, a PDF, a Google Doc) may
 * carry, as a multiple of the saved-article limit. They're held in memory,
 * inlined, until the article is saved and they move to storage, so this
 * bounds that memory, not what's stored. An ebook, which saves many articles,
 * has a per-book storage budget instead (`epub.ts`).
 */
const DOCUMENT_IMAGE_BUDGET_FACTOR = 2;

export function maxDocumentImageBytes(): number {
  return usageLimitsConfig.maxSavedArticleSizeBytes * DOCUMENT_IMAGE_BUDGET_FACTOR;
}
