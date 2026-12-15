import { describe, expect, it } from "vite-plus/test";

import { getErrorChainText } from "../test-utils/mock-logger.js";
import { parseSource } from "./source-parser.js";

describe("parseSource", () => {
  describe("GitHub URL parsing", () => {
    it.each([
      ["main/shared%20rules", "main", "shared rules"],
      ["main/%E8%A7%84%E5%88%99", "main", "规则"],
      // cspell:ignore Frules
      ["feature%2Frules/shared%23rules", "feature/rules", "shared#rules"],
      ["main/shared%2520rules", "main", "shared%20rules"],
    ])("should decode URL components once in %s", (suffix, ref, path) => {
      expect(parseSource(`https://github.com/owner/repo/tree/${suffix}`)).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref,
        path,
      });
    });

    it("should decode blob URLs with literal percent signs", () => {
      expect(parseSource("https://github.com/owner/repo/blob/main/100%25/rules.md")).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: "100%/rules.md",
      });
    });

    it("should parse basic GitHub URL", () => {
      const result = parseSource("https://github.com/owner/repo");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse GitHub URL with /tree/branch", () => {
      const result = parseSource("https://github.com/owner/repo/tree/main");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: undefined,
      });
    });

    it("should parse GitHub URL with /tree/branch/path", () => {
      const result = parseSource("https://github.com/owner/repo/tree/develop/packages/frontend");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "develop",
        path: "packages/frontend",
      });
    });

    it("should parse GitHub URL with /blob/branch/path", () => {
      const result = parseSource("https://github.com/owner/repo/blob/main/src/index.ts");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: "src/index.ts",
      });
    });

    it("should strip .git suffix from repo name", () => {
      const result = parseSource("https://github.com/owner/repo.git");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse www.github.com URL", () => {
      const result = parseSource("https://www.github.com/owner/repo");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should throw error for invalid GitHub URL", () => {
      expect(() => parseSource("https://github.com/owner")).toThrow(/Invalid github URL/);
    });

    it("should reject malformed percent-encoding with a descriptive error", () => {
      expect(() => parseSource("https://github.com/o/r/tree/main/100%/rules")).toThrow(
        "Invalid github URL: https://github.com/o/r/tree/main/100%/rules. Malformed percent-encoding in ref or path.",
      );
    });

    it("should reject malformed percent-encoding in the ref", () => {
      expect(() => parseSource("https://github.com/o/r/tree/100%/rules")).toThrow(
        /Malformed percent-encoding in ref or path/,
      );
    });

    it.each([
      "tree/main/..%2Fx",
      "tree/main/rules/..%2F..%2Fx",
      "tree/main/rules%2F..%2Fx",
      "tree/main/%2E%2E%2Fx",
      "tree/main/..%5Cx",
      "blob/main/..%2Fx",
    ])("should reject a decoded path with a '..' segment in %s", (suffix) => {
      expect(() => parseSource(`https://github.com/o/r/${suffix}`)).toThrow(
        /Path must not contain "\.\." segments/,
      );
    });

    it("should accept path segments that only contain '..' as part of a name", () => {
      expect(parseSource("https://github.com/o/r/tree/main/a..b/c..")).toEqual({
        provider: "github",
        owner: "o",
        repo: "r",
        ref: "main",
        path: "a..b/c..",
      });
    });
  });

  describe("GitLab URL parsing", () => {
    it("should parse basic GitLab URL", () => {
      const result = parseSource("https://gitlab.com/owner/repo");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse GitLab URL with /tree/branch", () => {
      const result = parseSource("https://gitlab.com/owner/repo/tree/main");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: undefined,
      });
    });

    it("should parse www.gitlab.com URL", () => {
      const result = parseSource("https://www.gitlab.com/owner/repo");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
      });
    });
  });

  describe("prefix format parsing", () => {
    it("should parse github:owner/repo", () => {
      const result = parseSource("github:owner/repo");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse gitlab:owner/repo", () => {
      const result = parseSource("gitlab:owner/repo");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse github:owner/repo@ref", () => {
      const result = parseSource("github:owner/repo@v1.0.0");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "v1.0.0",
      });
    });

    it("should parse gitlab:owner/repo:path", () => {
      const result = parseSource("gitlab:owner/repo:subdir");
      expect(result).toEqual({
        provider: "gitlab",
        owner: "owner",
        repo: "repo",
        path: "subdir",
      });
    });

    it("should parse github:owner/repo@ref:path", () => {
      const result = parseSource("github:owner/repo@main:packages/frontend");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
        path: "packages/frontend",
      });
    });
  });

  describe("shorthand parsing", () => {
    it("should parse basic owner/repo (defaults to github)", () => {
      const result = parseSource("owner/repo");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it("should parse owner/repo@ref", () => {
      const result = parseSource("owner/repo@main");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "main",
      });
    });

    it("should parse owner/repo:path", () => {
      const result = parseSource("owner/repo:packages/frontend");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        path: "packages/frontend",
      });
    });

    it("should parse owner/repo@ref:path", () => {
      const result = parseSource("owner/repo@v1.0.0:packages/frontend");
      expect(result).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
        ref: "v1.0.0",
        path: "packages/frontend",
      });
    });

    it("should throw error for invalid shorthand", () => {
      expect(() => parseSource("invalid")).toThrow(/Invalid source/);
    });

    it("should throw error for empty owner or repo", () => {
      expect(() => parseSource("/repo")).toThrow(/Invalid source/);
      expect(() => parseSource("owner/")).toThrow(/Invalid source/);
    });

    it("should throw error for empty ref after @", () => {
      expect(() => parseSource("owner/repo@")).toThrow(/Ref cannot be empty/);
    });

    it("should throw error for empty path after :", () => {
      expect(() => parseSource("owner/repo:")).toThrow(/Path cannot be empty/);
    });
  });

  describe("unknown provider handling", () => {
    it("should throw error for unknown URL host", () => {
      expect(() => parseSource("https://bitbucket.org/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
    });

    it("should reject subdomain spoofing attempts for GitHub", () => {
      expect(() => parseSource("https://phishing.github.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
      expect(() => parseSource("https://evil.github.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
    });

    it("should reject subdomain spoofing attempts for GitLab", () => {
      expect(() => parseSource("https://phishing.gitlab.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
      expect(() => parseSource("https://evil.gitlab.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
    });

    it("should reject suffix spoofing attempts", () => {
      expect(() => parseSource("https://notgithub.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
      expect(() => parseSource("https://notgitlab.com/owner/repo")).toThrow(
        /Unknown Git provider for host/,
      );
    });
  });

  describe("credentials in the source", () => {
    const SECRET = "s3cr3t-t0ken";

    function messageFor(source: string): string {
      try {
        parseSource(source);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error(`Expected ${JSON.stringify(source)} to be refused`);
    }

    it("ignores them when the URL is otherwise valid", () => {
      expect(parseSource(`https://x-access-token:${SECRET}@github.com/owner/repo`)).toEqual({
        provider: "github",
        owner: "owner",
        repo: "repo",
      });
    });

    it.each([
      // Too few path segments.
      [
        `https://user:${SECRET}@github.com/owner`,
        "Invalid github URL: https://***@github.com/owner.",
      ],
      // A ".." segment in the path.
      [
        `https://user:${SECRET}@github.com/owner/repo/tree/main/a%2F..%2Fb`,
        "Invalid github URL: https://***@github.com/owner/repo/tree/main/a%2F..%2Fb.",
      ],
      // Malformed percent-encoding.
      [
        `https://user:${SECRET}@github.com/owner/repo/tree/main/%E0%A4%A`,
        "Invalid github URL: https://***@github.com/owner/repo/tree/main/%E0%A4%A.",
      ],
      // A URL whose scheme was left out is read as a shorthand.
      [`user:${SECRET}@github.com/owner/repo`, "Invalid source: ***@github.com/owner/repo."],
    ])("keeps them out of the error for %s", (source, expectedStart) => {
      const message = messageFor(source);

      expect(message).toContain(expectedStart);
      expect(message).not.toContain(SECRET);
    });

    it.each([
      [` https://user:${SECRET}@github.com/owner/repo`],
      [`https:/user:${SECRET}@github.com/owner/repo`],
      [`//user:${SECRET}@github.com/owner/repo`],
      [`${SECRET}@github.com/owner/repo`],
      [`github:${SECRET}@github.com/owner/repo`],
      // The URL parser takes what precedes an unencoded "/", "?" or "#" for the host.
      [`https://user:${SECRET}/x@github.com/owner/repo`],
      [`https://${SECRET}/x@github.com/owner/repo`],
      [`https://user:${SECRET}?x@github.com/owner/repo`],
      [`https://user:${SECRET}#x@github.com/owner/repo`],
      [`https://user:12/${SECRET}@github.com/owner/repo`],
      // A fullwidth "@" makes the host invalid.
      [`https://user:${SECRET}＠github.com/owner/repo`],
    ])("refuses the malformed source %j without printing them", (source) => {
      let thrown: unknown;
      try {
        parseSource(source);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect(getErrorChainText(thrown)).not.toContain(SECRET);
    });

    it.each([
      [`https://oauth.v2/${SECRET}@github.com/owner/repo`],
      [`https://to.ken/${SECRET}@github.com/owner/repo`],
      [`https://to.ken/${SECRET}@github.com`],
      [`https://${SECRET}.ken/@github.com/owner/repo`],
    ])("does not name the dotted start of a token as the unknown host: %s", (source) => {
      const message = messageFor(source);

      expect(message).toContain("Unknown Git provider for host: ***.");
      expect(message).not.toContain(SECRET);
      expect(message).not.toMatch(/oauth\.v2|to\.ken/);
    });

    it("names the host it does not know when the URL is otherwise plain", () => {
      expect(messageFor(`https://user:${SECRET}@bitbucket.org/owner/repo`)).toContain(
        "Unknown Git provider for host: bitbucket.org.",
      );
    });

    it("keeps naming a shorthand whose @ introduces a ref", () => {
      expect(messageFor("owner/repo@")).toContain("Invalid source: owner/repo@.");
    });
  });
});
