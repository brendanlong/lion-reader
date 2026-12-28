/**
 * Upload extensions and the converter each one uses. Shared by the server's
 * type detection and the Upload button's file picker so they can't disagree.
 * Plain text goes through the Markdown converter, which renders it as paragraphs.
 */
export const UPLOAD_FILE_TYPES = {
  ".docx": "docx",
  ".pdf": "pdf",
  ".html": "html",
  ".htm": "html",
  ".md": "markdown",
  ".markdown": "markdown",
  ".txt": "markdown",
} as const;

export type SupportedFileType = (typeof UPLOAD_FILE_TYPES)[keyof typeof UPLOAD_FILE_TYPES];

export const SUPPORTED_UPLOAD_EXTENSIONS = Object.keys(UPLOAD_FILE_TYPES) as Array<
  keyof typeof UPLOAD_FILE_TYPES
>;

/** Ebooks import as a collection of chapters (`collections.importEbook`), not one article. */
export const EBOOK_UPLOAD_EXTENSIONS = [".epub"] as const;

const EBOOK_MEDIA_TYPE = "application/epub+zip";

const MEDIA_TYPES: Record<(typeof SUPPORTED_UPLOAD_EXTENSIONS)[number], string> = {
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".htm": "text/html",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
};

/** The media types of every file we take, articles and ebooks, for the PWA's share target. */
export const UPLOAD_MEDIA_TYPES = [...new Set([...Object.values(MEDIA_TYPES), EBOOK_MEDIA_TYPE])];

/** Whether a file is an ebook, by its name or, for one named without an extension, its type. */
export function isEbookFile(filename: string, mediaType?: string): boolean {
  const lower = filename.toLowerCase();
  return (
    EBOOK_UPLOAD_EXTENSIONS.some((ext) => lower.endsWith(ext)) || mediaType === EBOOK_MEDIA_TYPE
  );
}
