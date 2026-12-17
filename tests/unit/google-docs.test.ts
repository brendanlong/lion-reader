/**
 * Unit tests for Google Docs document ID extraction, title header stripping
 * and image inlining.
 */

import { afterEach, describe, it, expect, vi } from "vitest";
import { extractDocId, fetchPrivateGoogleDoc } from "../../src/server/google/docs";
import { stripTitleHeader } from "../../src/server/html/strip-title-header";

describe("Google Docs URL detection", () => {
  describe("extractDocId", () => {
    it("extracts document ID from standard Google Docs URLs", () => {
      expect(extractDocId("https://docs.google.com/document/d/1a2b3c4d5e6f7g8h9i0j/edit")).toBe(
        "1a2b3c4d5e6f7g8h9i0j"
      );
      expect(
        extractDocId(
          "https://docs.google.com/document/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit"
        )
      ).toBe("1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms");
    });

    it("extracts document ID from URLs with /pub", () => {
      expect(extractDocId("https://docs.google.com/document/d/1a2b3c4d5e6f7g8h9i0j/pub")).toBe(
        "1a2b3c4d5e6f7g8h9i0j"
      );
    });

    it("extracts document ID from URLs without trailing path", () => {
      expect(extractDocId("https://docs.google.com/document/d/1a2b3c4d5e6f7g8h9i0j/")).toBe(
        "1a2b3c4d5e6f7g8h9i0j"
      );
      expect(extractDocId("https://docs.google.com/document/d/1a2b3c4d5e6f7g8h9i0j")).toBe(
        "1a2b3c4d5e6f7g8h9i0j"
      );
    });

    it("extracts document ID from URLs with query parameters", () => {
      expect(
        extractDocId("https://docs.google.com/document/d/1a2b3c4d5e6f7g8h9i0j/edit?usp=sharing")
      ).toBe("1a2b3c4d5e6f7g8h9i0j");
    });

    it("extracts document IDs with hyphens and underscores", () => {
      expect(extractDocId("https://docs.google.com/document/d/abc-123_xyz/edit")).toBe(
        "abc-123_xyz"
      );
      expect(extractDocId("https://docs.google.com/document/d/1abc-def_ghi-123_xyz/edit")).toBe(
        "1abc-def_ghi-123_xyz"
      );
    });

    it("returns null for non-Google Docs URLs", () => {
      expect(extractDocId("https://example.com/document")).toBe(null);
      expect(extractDocId("https://docs.google.com/spreadsheets/d/1a2b3c4d5e6f7g8h9i0j/edit")).toBe(
        null
      );
    });

    it("returns null for Google Docs homepage URLs", () => {
      expect(extractDocId("https://docs.google.com")).toBe(null);
      expect(extractDocId("https://docs.google.com/document")).toBe(null);
      expect(extractDocId("https://docs.google.com/document/")).toBe(null);
    });

    it("returns null for invalid URLs", () => {
      expect(extractDocId("not a url")).toBe(null);
      expect(extractDocId("")).toBe(null);
      expect(extractDocId("docs.google.com/document/d/1a2b3c4d5e6f7g8h9i0j/edit")).toBe(null);
    });
  });
});

describe("stripTitleHeader", () => {
  it("strips header when it matches the title exactly", () => {
    const html = "<h1>My Document</h1><p>Content here</p>";
    expect(stripTitleHeader(html, "My Document")).toBe("<p>Content here</p>");
  });

  it("strips header with case-insensitive matching", () => {
    const html = "<h1>MY DOCUMENT</h1><p>Content here</p>";
    expect(stripTitleHeader(html, "my document")).toBe("<p>Content here</p>");
  });

  it("strips header with whitespace normalization", () => {
    const html = "<h1>My   Document</h1><p>Content here</p>";
    expect(stripTitleHeader(html, "My Document")).toBe("<p>Content here</p>");
  });

  it("strips h2-h6 headers when they match", () => {
    expect(stripTitleHeader("<h2>Title</h2><p>Content</p>", "Title")).toBe("<p>Content</p>");
    expect(stripTitleHeader("<h3>Title</h3><p>Content</p>", "Title")).toBe("<p>Content</p>");
    expect(stripTitleHeader("<h4>Title</h4><p>Content</p>", "Title")).toBe("<p>Content</p>");
    expect(stripTitleHeader("<h5>Title</h5><p>Content</p>", "Title")).toBe("<p>Content</p>");
    expect(stripTitleHeader("<h6>Title</h6><p>Content</p>", "Title")).toBe("<p>Content</p>");
  });

  it("preserves header when it does not match the title", () => {
    const html = "<h1>Different Title</h1><p>Content here</p>";
    expect(stripTitleHeader(html, "My Document")).toBe(html);
  });

  it("preserves content when first element is not a header", () => {
    const html = "<p>First paragraph</p><h1>Title</h1><p>Content</p>";
    expect(stripTitleHeader(html, "Title")).toBe(html);
  });

  it("preserves content when there is non-whitespace text before first element", () => {
    const html = "Some text<h1>Title</h1><p>Content</p>";
    expect(stripTitleHeader(html, "Title")).toBe(html);
  });

  it("ignores leading whitespace before header", () => {
    const html = "  \n  <h1>Title</h1><p>Content</p>";
    expect(stripTitleHeader(html, "Title")).toBe("<p>Content</p>");
  });

  it("handles nested tags inside header", () => {
    const html = "<h1><strong>My</strong> <em>Document</em></h1><p>Content</p>";
    expect(stripTitleHeader(html, "My Document")).toBe("<p>Content</p>");
  });

  it("preserves content when HTML is empty", () => {
    expect(stripTitleHeader("", "Title")).toBe("");
  });

  it("preserves content when HTML has no elements", () => {
    const html = "Just plain text";
    expect(stripTitleHeader(html, "Title")).toBe(html);
  });

  it("strips trailing newlines after removed header", () => {
    const html = "<h1>Title</h1>\n\n<p>Content</p>";
    expect(stripTitleHeader(html, "Title")).toBe("<p>Content</p>");
  });

  it("handles header with HTML entities", () => {
    const html = "<h1>Title &amp; Subtitle</h1><p>Content</p>";
    expect(stripTitleHeader(html, "Title & Subtitle")).toBe("<p>Content</p>");
  });

  it("handles self-closing tags inside header", () => {
    const html = "<h1>Title<br/>Text</h1><p>Content</p>";
    expect(stripTitleHeader(html, "TitleText")).toBe("<p>Content</p>");
  });

  it("handles header with attributes", () => {
    const html = '<h1 class="title" id="main">My Document</h1><p>Content</p>';
    expect(stripTitleHeader(html, "My Document")).toBe("<p>Content</p>");
  });
});

describe("Google Docs images", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("inlines images fetched from their contentUri without our credentials", async () => {
    vi.stubEnv("ALLOW_PRIVATE_NETWORK_FETCH", "true");
    const contentUri = "https://docs.google.com/docs-images-rt/abc?key=xyz";
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const doc = {
      documentId: "doc1",
      title: "Doc",
      body: {
        content: [
          { paragraph: { elements: [{ inlineObjectElement: { inlineObjectId: "img1" } }] } },
        ],
      },
      inlineObjects: {
        img1: {
          objectId: "img1",
          inlineObjectProperties: { embeddedObject: { imageProperties: { contentUri } } },
        },
      },
    };
    // docs.google.com answers 403 to an image request carrying an OAuth token
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url !== contentUri) return Response.json(doc);
        if (new Headers(init.headers).has("Authorization")) {
          return new Response(null, { status: 403 });
        }
        return new Response(png, { headers: { "Content-Type": "image/png" } });
      })
    );

    const result = await fetchPrivateGoogleDoc("doc1", "user-token", null);

    expect(result?.html).toContain(`src="data:image/png;base64,${png.toString("base64")}"`);
    expect(result?.html).not.toContain(contentUri);
  });
});
