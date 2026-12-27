import { join, resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  isRemovedInPreview,
  recordPreviewChange,
  withPreviewWriteOverlay,
} from "./preview-write-overlay.js";

describe("isRemovedInPreview", () => {
  const dir = resolve("skills", "demo");
  const file = join(dir, "SKILL.md");

  it("should report a removed path and everything below a removed directory", async () => {
    await withPreviewWriteOverlay(async () => {
      expect(isRemovedInPreview(dir)).toBe(false);
      recordPreviewChange({ filePath: dir, content: null });

      expect(isRemovedInPreview(dir)).toBe(true);
      expect(isRemovedInPreview(file)).toBe(true);
      expect(isRemovedInPreview(`${dir}-2`)).toBe(false);
      expect(isRemovedInPreview(resolve("skills"))).toBe(false);
    });
  });

  it("should not report a file written after its directory was removed", async () => {
    await withPreviewWriteOverlay(async () => {
      recordPreviewChange({ filePath: dir, content: null });
      recordPreviewChange({ filePath: file, content: "new" });

      expect(isRemovedInPreview(file)).toBe(false);
      expect(isRemovedInPreview(join(dir, "old.md"))).toBe(true);
    });
  });

  it("should report nothing outside a preview", () => {
    recordPreviewChange({ filePath: dir, content: null });
    expect(isRemovedInPreview(dir)).toBe(false);
  });
});
