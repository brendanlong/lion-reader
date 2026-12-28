import { describe, expect, it } from "vitest";
import { readSharedUrl, SHARE_TARGET_FIELDS } from "@/lib/share-target";

function share(fields: Partial<Record<keyof typeof SHARE_TARGET_FIELDS, string>>): FormData {
  const formData = new FormData();
  for (const [field, value] of Object.entries(fields)) {
    formData.set(SHARE_TARGET_FIELDS[field as keyof typeof SHARE_TARGET_FIELDS], value);
  }
  return formData;
}

describe("readSharedUrl", () => {
  it.each([
    [
      "the url field",
      { url: "https://a.example/x", text: "https://b.example" },
      "https://a.example/x",
    ],
    ["a URL in the text", { text: "Look at this https://b.example/y now" }, "https://b.example/y"],
  ])("takes %s", (_, fields, url) => {
    expect(readSharedUrl(share(fields))).toEqual({ url });
  });

  it.each([
    ["text without a URL", { text: "just words" }, "no_url"],
    ["nothing", { title: "A title" }, "no_url_or_file"],
  ])("reports %s", (_, fields, error) => {
    expect(readSharedUrl(share(fields))).toEqual({ error });
  });
});
