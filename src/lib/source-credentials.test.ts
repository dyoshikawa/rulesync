import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import {
  redactRequestUrlForLog,
  redactSourceForLog,
  redactSourceInText,
  sourceHasCredentials,
  stripSourceCredentials,
  warnAboutSourceCredentials,
} from "./source-credentials.js";

const SECRET = "s3cr3t-t0ken";

describe("redactSourceForLog", () => {
  it.each([
    [
      `https://user:${SECRET}@example.com/team/skills.git`,
      "https://***@example.com/team/skills.git",
    ],
    [`https://${SECRET}@github.com/org/repo`, "https://***@github.com/org/repo"],
    [`http://user:${SECRET}@registry.example.com/`, "http://***@registry.example.com/"],
    [`ssh://deploy:${SECRET}@example.com/team/skills.git`, "ssh://***@example.com/team/skills.git"],
    // An unencoded "/" or "?" in the password makes the URL parser misread the host.
    [`https://user:${SECRET}/x@example.com/repo`, "https://***@example.com/repo"],
    [`https://user:12?${SECRET}@example.com/repo`, "https://***…"],
    // A token in the query string or the fragment (a signed tarball URL, say).
    [`https://cdn.example.com/pkg.tgz?token=${SECRET}`, "https://cdn.example.com/pkg.tgz?…"],
    [`https://example.com/repo#token=${SECRET}`, "https://example.com/repo"],
    // A token with an unencoded "/" where an SSH user name goes.
    [`ssh://${SECRET}/x@example.com/repo`, "ssh://***@example.com/repo"],
    // A URL whose scheme was left out.
    [`user:${SECRET}@github.com/org/repo`, "***@github.com/org/repo"],
  ])("hides the credentials of %s", (source, expected) => {
    expect(redactSourceForLog(source)).toBe(expected);
    expect(redactSourceForLog(source)).not.toContain(SECRET);
  });

  it.each([
    "org/repo",
    "org/repo@v1.2.3",
    "org/repo@main:path/to/skills",
    "github:org/repo@main",
    "gitlab:group/project",
    "git@github.com:org/repo.git",
    "@scope/package",
    "https://github.com/org/repo",
    "https://GitHub.com/Org/Repo/tree/main/skills",
    "https://example.com:443/team/skills.git",
    "file:///srv/git/skills.git",
    "ssh://git@github.com/org/repo.git",
  ])("shows %s as it was written", (source) => {
    expect(redactSourceForLog(source)).toBe(source);
  });
});

describe("redactRequestUrlForLog", () => {
  it("keeps an @ in the path, which a scoped package's tarball URL has", () => {
    const url = "https://registry.npmjs.org/@acme/skills/-/skills-1.0.0.tgz";

    expect(redactRequestUrlForLog(url)).toBe(url);
  });

  it("hides the query string", () => {
    expect(redactRequestUrlForLog(`http://localhost:4873/@acme/a.tgz?token=${SECRET}`)).toBe(
      "http://localhost:4873/@acme/a.tgz?…",
    );
  });

  it("hides user information", () => {
    expect(redactRequestUrlForLog(`https://user:${SECRET}@cdn.example.com/@acme/a.tgz`)).toBe(
      "https://***@acme/a.tgz",
    );
  });

  it("hides the credentials of a URL that does not parse", () => {
    expect(redactRequestUrlForLog(`https://user:${SECRET}@`)).not.toContain(SECRET);
  });
});

describe("redactSourceInText", () => {
  it("replaces every verbatim occurrence of the source", () => {
    const source = `https://user:${SECRET}@example.com/repo.git`;
    const text = `Command failed: git clone -- ${source} /tmp/x\nfatal: unable to access '${source}/'`;

    expect(redactSourceInText({ text, source })).toBe(
      "Command failed: git clone -- https://***@example.com/repo.git /tmp/x\nfatal: unable to access 'https://***@example.com/repo.git/'",
    );
  });

  it("leaves the text alone when the source has nothing to hide", () => {
    const text = "Ref not found in org/repo";

    expect(redactSourceInText({ text, source: "org/repo" })).toBe(text);
  });
});

describe("sourceHasCredentials and stripSourceCredentials", () => {
  it.each([
    [`https://user:${SECRET}@example.com/team/skills.git`, "https://example.com/team/skills.git"],
    [`https://${SECRET}@github.com/org/repo`, "https://github.com/org/repo"],
    [`HTTPS://${SECRET}@github.com/org/repo`, "HTTPS://github.com/org/repo"],
    [`http://user:${SECRET}@registry.example.com`, "http://registry.example.com"],
    [`ssh://deploy:${SECRET}@example.com/team/skills.git`, "ssh://example.com/team/skills.git"],
    [
      `https://user:${SECRET}@example.com/team/skills#path=a&ref=main`,
      "https://example.com/team/skills#path=a&ref=main",
    ],
  ])("strips the credentials of %s", (source, expected) => {
    expect(sourceHasCredentials(source)).toBe(true);
    expect(stripSourceCredentials(source)).toBe(expected);
  });

  it.each([
    "org/repo@v1",
    "git@github.com:org/repo.git",
    "ssh://git@github.com/org/repo.git",
    "https://github.com/org/repo",
    "https://example.com/team/repo@v1",
    "@scope/package",
  ])("finds no credentials in %s", (source) => {
    expect(sourceHasCredentials(source)).toBe(false);
    expect(stripSourceCredentials(source)).toBe(source);
  });
});

describe("warnAboutSourceCredentials", () => {
  it("warns about a source URL with credentials, without printing them", () => {
    const logger = createMockLogger();

    warnAboutSourceCredentials({
      sources: [
        { source: "org/repo" },
        { source: `https://user:${SECRET}@example.com/team/skills.git`, transport: "git" },
      ],
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]?.[0]);
    expect(message).toContain('Source "https://***@example.com/team/skills.git" has credentials');
    expect(message).not.toContain(SECRET);
  });

  it("warns about an npm registry URL with credentials, without printing them", () => {
    const logger = createMockLogger();

    warnAboutSourceCredentials({
      sources: [
        {
          source: "@acme/skills",
          transport: "npm",
          registry: `https://user:${SECRET}@registry.example.com`,
        },
      ],
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]?.[0]);
    expect(message).toContain('The registry "https://***@registry.example.com" of source');
    expect(message).not.toContain(SECRET);
  });

  it("stays silent for sources without credentials", () => {
    const logger = createMockLogger();

    warnAboutSourceCredentials({
      sources: [
        { source: "org/repo@v1" },
        { source: "ssh://git@github.com/org/repo.git", transport: "git" },
        { source: "@acme/skills", transport: "npm", registry: "https://registry.example.com" },
      ],
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
