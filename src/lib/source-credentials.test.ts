import { describe, expect, it } from "vite-plus/test";

import { createMockLogger, getErrorChainText } from "../test-utils/mock-logger.js";
import {
  findOccurrenceRuns,
  redactRequestUrlForLog,
  redactSourceForLog,
  redactSourceInError,
  redactSourceInText,
  sourceHasCredentials,
  stripSourceCredentials,
  stripSourceQueryAndFragment,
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
    // A percent-encoded "@" as the separator: the URL does not parse to a host.
    [
      `https://user:${SECRET}%40example.com/team/skills.git`,
      "https://***@example.com/team/skills.git",
    ],
    [
      `https://user:${SECRET}%40example.com/team/skills.git?x=1`,
      "https://***@example.com/team/skills.git?…",
    ],
    [`https://${SECRET}%40example.com/team/skills.git`, "https://***@example.com/team/skills.git"],
    [`user:${SECRET}%40github.com/org/repo`, "***@github.com/org/repo"],
    // ... also after a literal "@" in the user name.
    [`https://me@corp.example:${SECRET}%40example.com/o/r`, "https://***@example.com/o/r"],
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
    "git+ssh://git@github.com/org/repo.git",
    // An "@" in the path of a URL whose authority is plainly a host.
    "https://github.com/org/repo/tree/release@1.0",
    "file:///home/me@work/repo",
    "https://npm.pkg.example.com/@scope/",
    "http://localhost:4873/@scope/name",
    "https://[::1]:8443/team/repo@v1",
    "name@1.2.3",
    "@scope/name@^1.0.0",
    "plugin@marketplace",
    // An SSH login name on a host without a dot (an internal server, an alias).
    "ssh://git@host/o/r",
    "ssh://git@host:2222/o/r.git",
    "ssh://git@intranet/o/r",
    // An "@" in the ref or the path of a repository shorthand.
    "owner/repo@pkg@1.0.0",
    "owner/repo@v1:skills/@scope/x",
    // An apm dependency with a ref.
    "owner/repo#v1",
    "owner/repo/sub/path#v1",
    // A local path.
    "/home/me@work/repo",
    "./vendor/me@work/repo",
    "../me@work/repo",
    "~/me@work/repo",
    "https://registry.npmjs.org/@scope/name/-/name-1.0.0.tgz",
    // After a host parseSource knows, every "@" belongs to the path.
    "https://github.com/o/r/tree/feature@2/skills",
    "https://github.com/o/r/tree/@scope/pkg@1.0.0/skills",
    "https://www.gitlab.com/o/r/-/tree/feature@2/skills",
    "https://GitHub.com:443/o/r/tree/a@b.example/skills",
    // After another host, one "@" that nothing host-like follows.
    "https://git.example.com/o/r/tree/release@1.0",
    "https://git.example.com/o/r/tree/release@v1.0.0-rc.1",
    "https://npm.pkg.example.com/@scope",
    "https://npm.pkg.example.com/@scope/name",
    // A percent-encoded "@" in the path of a URL that parses to a host.
    "https://npm.pkg.example.com/%40scope%2Fname",
    "https://github.com/org/repo/tree/feature%402",
    "file:///home/me%40work/repo",
  ])("shows %s as it was written", (source) => {
    expect(redactSourceForLog(source)).toBe(source);
  });
});

describe("redactSourceForLog with a source no transport accepts", () => {
  // Each of these is rejected, and the rejection prints it.
  it.each([
    [` https://user:${SECRET}@fake.invalid/o/r.git`],
    [`\thttps://user:${SECRET}@fake.invalid/o/r.git`],
    [`https:/user:${SECRET}@github.com/o/r`],
    [`//user:${SECRET}@github.com/o/r`],
    [`${SECRET}@github.com/o/r`],
    [`"https://user:${SECRET}@fake.invalid/o/r.git"`],
    [`<https://user:${SECRET}@fake.invalid/o/r.git>`],
    [`url:https://user:${SECRET}@fake.invalid/o/r.git`],
    [`github:${SECRET}@github.com/o/r`],
    [`https://user:${SECRET}＠fake.invalid/o/r.git`],
    [`git+https://${SECRET}@fake.invalid/o/r.git`],
    [`git+http://${SECRET}@fake.invalid/o/r.git`],
    [`git://${SECRET}@fake.invalid/o/r.git`],
    [`ftp://${SECRET}@fake.invalid/o/r.git`],
    [`https://${SECRET}/x@github.com/o/r`],
    [`https://evil.example\\@${SECRET}@github.com/o/r`],
    // A dotted token with an unencoded "/" looks like a host with a path.
    [`https://nohost.invalid/${SECRET}@fake.invalid/o/r.git`],
    [`https://oauth.v2/${SECRET}@github.com/o/r`],
    [`https://first.last:12345/${SECRET}@127.0.0.1:9/o/r.git`],
    [`https://${SECRET}.x/y@github.com/o/r`],
    [`ssh://git@host/${SECRET}@fake.invalid/o/r`],
    [`/${SECRET}:x@github.com/o/r`],
  ])("hides the credentials of %j", (source) => {
    expect(redactSourceForLog(source)).not.toContain(SECRET);
    expect(redactSourceInText({ text: `refused: ${source}`, source })).not.toContain(SECRET);
  });

  it("keeps the host and path of such a source where it can", () => {
    expect(redactSourceForLog(` https://user:${SECRET}@fake.invalid/o/r.git`)).toBe(
      "https://***@fake.invalid/o/r.git",
    );
    expect(redactSourceForLog(`${SECRET}@github.com/o/r`)).toBe("***@github.com/o/r");
    expect(redactSourceForLog(`git+https://${SECRET}@fake.invalid/o/r.git`)).toBe(
      "git+https://***@fake.invalid/o/r.git",
    );
  });

  it.each([
    // After a host that is not known, only one "@" that nothing host-like follows is trusted.
    ["https://git.example.com/o/r/tree/feature@2/skills", "https://***@2/skills"],
    ["https://git.example.com/o/name@1.2.3-beta.rc", "https://***@1.2.3-beta.rc"],
    ["https://git.example.com/@scope/pkg@1.0.0", "https://***@1.0.0"],
    // A dotted scope reads like a host.
    ["https://npm.pkg.example.com/@my.scope/name", "https://***@my.scope/name"],
  ])("hides part of the harmless URL %s, the price of the rule", (source, expected) => {
    expect(redactSourceForLog(source)).toBe(expected);
  });

  it.each([
    [`https://to.invalid/${SECRET}@fake.invalid`],
    [`https://to.ken/${SECRET}@github.com`],
    [`https://to.invalid/${SECRET}@registry.invalid`],
    [`https://to.invalid/${SECRET}@fake.invalid?ref=/a`],
    [`https://to.invalid/${SECRET}@fake.invalid:8443`],
    [`https://to.invalid/${SECRET}@fake.invalid#main`],
    [`https://to.invalid/${SECRET}＠fake.invalid`],
    [`https://to.invalid/${SECRET}@fake.invalid\\o\\r`],
    [`https://to.invalid/${SECRET}@fake.invalid.`],
    [`https://to.invalid/${SECRET}@localhost`],
    [`https://to.invalid/${SECRET}@127.0.0.1`],
    [`https://to.invalid/${SECRET}@[::1]`],
    [`https://to.invalid/${SECRET}@a@fake.invalid`],
    [`https://to.invalid/@${SECRET}@fake.invalid/o/r`],
    // A dotted token that ends with an unencoded "/".
    [`https://${SECRET}.invalid/@fake.invalid/o/r.git`],
    [`https://${SECRET}.ken/@github.com/o/r`],
    [`https://${SECRET}.invalid/@registry.invalid/npm`],
    [`https://${SECRET}.invalid/@localhost/o/r`],
    [`https://${SECRET}.invalid/@127.0.0.1/o/r`],
    [`https://${SECRET}.invalid/@fake.invalid:8443/o/r`],
    // A host in another script.
    [`https://to.ken/${SECRET}@例え.テスト`],
    [`https://to.ken/${SECRET}@例え.jp`],
    [`https://to.ken/${SECRET}@xn--r8jz45g.xn--zckzah`],
  ])("hides a token that ends in the path, in front of the real host: %s", (source) => {
    expect(redactSourceForLog(source)).not.toContain(SECRET);
    // The safety net for forwarded text finds the token too.
    const forwarded = `fatal: unable to access '${source}/'`;
    expect(redactSourceInText({ text: forwarded, source })).not.toContain(SECRET);
  });

  it("replaces a dotted token that ends with a slash in forwarded text", () => {
    const source = `https://${SECRET}.invalid/@fake.invalid/o/r.git`;

    expect(
      redactSourceInText({
        text: `fatal: unable to access 'https://${SECRET}.invalid/@fake.invalid/o/r.git/'`,
        source,
      }),
    ).toBe("fatal: unable to access 'https://***@fake.invalid/o/r.git/'");
  });

  it.each([
    // The token on its own, which the path segment it ended up in holds.
    [`https://to.ken/${SECRET}@host.example/o/r`, `remote: invalid token ${SECRET}`],
    [`https://user:to.ken/${SECRET}@host.example/o/r`, `remote: invalid token ${SECRET}`],
    // The dotted token without the "/" it ends with, read as the host.
    [
      `https://${SECRET}.invalid/@fake.invalid/o/r.git`,
      `fatal: unable to access 'https://${SECRET}.invalid/': Could not resolve host: ${SECRET}.invalid`,
    ],
    [
      `https://${SECRET}.invalid//@fake.invalid/o/r.git`,
      `Could not resolve host: ${SECRET}.invalid`,
    ],
  ])("replaces the pieces of such a token in forwarded text: %s", (source, text) => {
    expect(redactSourceInText({ text, source })).not.toContain(SECRET);
  });

  it("leaves short path words alone when an @ in the path reads as the end of user information", () => {
    const source = "https://git-server/team/skills@v1";

    expect(redactSourceInText({ text: "No skills found for team", source })).toBe(
      "No skills found for team",
    );
  });

  it("hides a long piece even where it is harmless, and leaves a short one visible", () => {
    // Accepted: the dotless host of a harmless URL is as long as a token piece.
    expect(
      redactSourceInText({
        text: "Could not resolve host: git-server",
        source: "https://git-server/team/skills@v1",
      }),
    ).toBe("Could not resolve host: ***");
    // A piece under 8 characters is not searched for on its own.
    expect(
      redactSourceInText({
        text: `Could not resolve host: to.ken; invalid token ${SECRET}`,
        source: `https://to.ken/${SECRET}@host.example/o/r`,
      }),
    ).toBe("Could not resolve host: to.ken; invalid token ***");
  });

  it("searches for a bounded number of pieces, the first and the last ones", () => {
    const pieces = Array.from(
      { length: 12_000 },
      (_, index) => `piece-${String(index).padStart(5, "0")}`,
    );
    const source = `https://h.example/${pieces.join("/")}/${SECRET}@host.example/o/r`;
    const text = `piece-00000 piece-06000 ${SECRET}`;

    const redacted = redactSourceInText({ text, source });

    expect(redacted).not.toContain(SECRET);
    expect(redacted).not.toContain("piece-00000");
    expect(redacted).toContain("piece-06000");
  });

  it("decides whether a path ends in a host in time proportional to its length", () => {
    const source = `https://h.example/x@${"a.".repeat(400_000)}!`;
    const start = performance.now();

    redactSourceForLog(source);

    expect(performance.now() - start).toBeLessThan(1500);
  });

  it("replaces such a token in text that spells the URL differently", () => {
    const source = `https://to.ken/${SECRET}@host.example`;

    expect(
      redactSourceInText({
        text: `fatal: unable to access 'https://to.ken/${SECRET}@host.example/'`,
        source,
      }),
    ).toBe("fatal: unable to access 'https://***@host.example/'");
  });

  it("takes time in proportion to the length of the path", () => {
    const source = `https://h.example/${"a@".repeat(400_000)}`;
    const start = performance.now();

    expect(redactSourceForLog(source)).not.toContain("a@a@");
    redactSourceInText({ text: "nothing to replace", source });

    // A scan per "@" took seconds for this input; one pass takes milliseconds.
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it("does not print a local path with a control character as written", () => {
    const shown = redactSourceForLog(`/x\n${SECRET}:line@y`);

    expect(shown).not.toContain("\n");
    expect(shown).not.toContain(SECRET);
  });

  it("hides only the query string and fragment of a URL without user information", () => {
    expect(redactSourceForLog(`https://github.com/o/r@v1?token=${SECRET}`)).toBe(
      "https://github.com/o/r@v1?…",
    );
    expect(redactSourceForLog(`https://github.com/o/r#token=${SECRET}`)).toBe(
      "https://github.com/o/r",
    );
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

  it("replaces the credentials wherever they occur, however the URL is spelled", () => {
    const source = `https://ci-user:p%40ss-${SECRET}@Example.com/team/repo.git`;
    const text = [
      "fatal: unable to access 'https://ci-user:p%40ss-" + SECRET + "@example.com/team/repo/'",
      `remote: invalid credentials for ci-user:p@ss-${SECRET}`,
      `password p%40ss-${SECRET} rejected`,
      `password "p@ss-${SECRET}" rejected`,
    ].join("\n");

    const redacted = redactSourceInText({ text, source });

    expect(redacted).not.toContain(SECRET);
    expect(redacted).toContain("unable to access 'https://***@example.com/team/repo/'");
    expect(redacted).toContain('password "***" rejected');
  });

  it("leaves the user name alone when the URL has a password", () => {
    const source = `https://token:${SECRET}@Host.example/o/r.git`;
    const text = `fatal: could not read token for 'https://token:${SECRET}@host.example/o/r.git': invalid token ${SECRET}`;

    expect(redactSourceInText({ text, source })).toBe(
      "fatal: could not read token for 'https://***@host.example/o/r.git': invalid token ***",
    );
  });

  it("replaces a token given as the user name alone", () => {
    const source = `https://${SECRET}@example.com/team/repo.git`;

    expect(redactSourceInText({ text: `bad token ${SECRET} for example.com`, source })).toBe(
      "bad token *** for example.com",
    );
  });

  it("does not touch the login name of an SSH remote or the ref of a shorthand", () => {
    const text = "git could not reach the remote at main";

    expect(redactSourceInText({ text, source: "ssh://git@example.com/team/repo" })).toBe(text);
    expect(redactSourceInText({ text, source: "org/repo@main" })).toBe(text);
    expect(redactSourceInText({ text, source: "git@example.com:team/repo" })).toBe(text);
  });

  it("replaces a query string token however the URL around it is spelled", () => {
    const source = `HTTPS://Host.Example:443/o/r.git?access_token=${SECRET}`;
    const text = `fatal: unable to access 'https://host.example/o/r.git?access_token=${SECRET}/'`;

    expect(redactSourceInText({ text, source })).toBe(
      "fatal: unable to access 'https://host.example/o/r.git?***/'",
    );
  });

  it.each([
    ["https://host.example/o/r.git?=", "data=1 a=b == x"],
    ["https://host.example/o/r.git?a=", "data=1 a=b == x"],
    ["https://host.example/o/r.git?x=1&y=2", "x=1&y=2 and x=1"],
    ["https://host.example/o/r.git?&&", "a&&b"],
  ])("does not search for a query string of short values: %s", (source, text) => {
    expect(redactSourceInText({ text, source })).toBe(text);
  });

  it("searches for a query string with one long value", () => {
    const source = `https://host.example/o/r.git?x=1&token=${SECRET}`;

    expect(redactSourceInText({ text: `query x=1&token=${SECRET}`, source })).toBe("query ***");
  });

  it("replaces a query string token in its percent-decoded and parsed spellings", () => {
    const source = `https://host.example/o/r.git?token=${SECRET}%2Fx&a=b c`;
    const text = [
      `decoded https://host.example/o/r.git?token=${SECRET}/x&a=b c`,
      `parsed https://host.example/o/r.git?token=${SECRET}%2Fx&a=b%20c`,
    ].join("\n");

    expect(redactSourceInText({ text, source })).not.toContain(SECRET);
  });

  it("replaces the credentials before a percent-encoded '@' however they are quoted", () => {
    const source = `https://user:${SECRET}%40example.com/o/r.git`;
    const text = [
      `fatal: unable to access '${source}/': Port number was not a decimal number`,
      `password ${SECRET} rejected for user:${SECRET}`,
    ].join("\n");

    const redacted = redactSourceInText({ text, source });

    expect(redacted).not.toContain(SECRET);
    expect(redacted).toContain("unable to access 'https://***@example.com/o/r.git/'");
  });

  it("replaces the credentials before a percent-encoded '@' after a literal '@'", () => {
    const source = `https://me@corp.example:${SECRET}%40example.com/o/r`;
    const text = `could not reach corp.example:${SECRET}; token ${SECRET}`;

    expect(redactSourceInText({ text, source })).toBe(
      "could not reach corp.example:***; token ***",
    );
  });

  it("still replaces what precedes the literal '@' when a percent-encoded '@' follows it", () => {
    const source = `https://${SECRET}@%40example.com/o/r`;

    expect(redactSourceInText({ text: `bad token ${SECRET}`, source })).toBe("bad token ***");
  });

  it("searches for each long query parameter value on its own", () => {
    const source = `https://host.example/o/r.git?a=1&access_token=${SECRET}`;

    expect(redactSourceInText({ text: `rejected access_token=${SECRET} (a=1)`, source })).toBe(
      "rejected access_token=*** (a=1)",
    );
  });

  it("leaves a query parameter without '=' to the search for the whole query string", () => {
    const source = "https://host.example/o/r.git?x=1&download";

    expect(redactSourceInText({ text: "Failed to download from host", source })).toBe(
      "Failed to download from host",
    );
    expect(redactSourceInText({ text: "query x=1&download", source })).toBe("query ***");
  });

  it.each([
    [
      "a query value that overlaps the password",
      "https://u:SECRET-TOKEN@host.example/r?v=abcdefghSECRET",
      "error: abcdefghSECRET-TOKEN",
      "error: ***",
    ],
    [
      "a query value that touches the password",
      `https://u:${SECRET}@host.example/r?v=abcdefgh1234`,
      `error: ${SECRET}abcdefgh1234 end`,
      "error: *** end",
    ],
    [
      "occurrences of one value that overlap each other",
      `https://host.example/r?v=${"ab".repeat(4)}`,
      `error: ${"ab".repeat(5)} end`,
      "error: *** end",
    ],
    [
      "occurrences apart from each other",
      `https://u:${SECRET}@host.example/r?v=abcdefgh1234`,
      `error: ${SECRET} and abcdefgh1234`,
      "error: *** and ***",
    ],
  ])("leaves no character of a secret with %s", (_label, source, text, expected) => {
    expect(redactSourceInText({ text, source })).toBe(expected);
  });

  it("finds overlapping occurrences in time proportional to the length of the text", () => {
    const source = `https://host.example/r?v=${"a".repeat(10_000)}`;
    const start = performance.now();

    expect(redactSourceInText({ text: `x${"a".repeat(1_000_000)}x`, source })).toBe("x***x");
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it("masks many periodic secrets over a long text as one union", () => {
    const values = Array.from({ length: 32 }, (_, index) => `v${index}=${"a".repeat(8 + index)}`);
    const source = `https://host.example/r?${values.join("&")}`;

    expect(redactSourceInText({ text: `x${"a".repeat(100_000)}x`, source })).toBe("x***x");
  });

  it("does not search for a short query parameter value on its own", () => {
    const source = `https://host.example/o/r.git?a=1&lang=english`;

    expect(redactSourceInText({ text: "lang=english was ignored", source })).toBe(
      "lang=english was ignored",
    );
  });

  it("searches for a bounded number of query parameter values, the first and the last ones", () => {
    const values = Array.from(
      { length: 12_000 },
      (_, index) => `value-${String(index).padStart(5, "0")}`,
    );
    const source = `https://host.example/o/r.git?${values.map((value) => `k=${value}`).join("&")}`;
    const text = "value-00000 value-06000 value-11999";

    expect(redactSourceInText({ text, source })).toBe("*** value-06000 ***");
  });

  it("leaves the text alone when the source has nothing to hide", () => {
    const text = "Ref not found in org/repo";

    expect(redactSourceInText({ text, source: "org/repo" })).toBe(text);
  });
});

describe("redactSourceInError", () => {
  const source = `https://ci-user:${SECRET}@example.com/team/repo.git`;

  it("returns a copy without the credentials anywhere in its cause chain", () => {
    const inner = new Error(`connect failed for ${source}`);
    const failure = Object.assign(
      new Error(`Command failed: git clone -- ${source} /tmp/x`, { cause: inner }),
      { code: 128, stderr: `fatal: unable to access '${source}/'`, stdout: "" },
    );

    const redacted = redactSourceInError({ error: failure, source });

    expect(getErrorChainText(failure)).toContain(SECRET);
    expect(getErrorChainText(redacted)).not.toContain(SECRET);
    expect(redacted).toBeInstanceOf(Error);
    expect(redacted).toMatchObject({
      message: "Command failed: git clone -- https://***@example.com/team/repo.git /tmp/x",
      code: 128,
      stderr: "fatal: unable to access 'https://***@example.com/team/repo.git/'",
    });
  });

  it("ends a cause chain that loops back on itself", () => {
    const first = new Error(`first ${source}`);
    const second = new Error(`second ${source}`, { cause: first });
    first.cause = second;

    const redacted = redactSourceInError({ error: first, source });

    expect(getErrorChainText(redacted)).not.toContain(SECRET);
    expect(getErrorChainText(redacted)).toContain("second https://***@example.com/team/repo.git");
  });

  it("redacts a cause that is not an Error", () => {
    const withText = new Error("outer", { cause: `git said ${source}` });
    const withObject = new Error("outer", { cause: { stderr: `fatal: ${source}`, code: 128 } });

    expect(redactSourceInError({ error: withText, source })).toMatchObject({
      cause: "git said https://***@example.com/team/repo.git",
    });
    expect(redactSourceInError({ error: withObject, source })).toMatchObject({
      cause: { stderr: "fatal: https://***@example.com/team/repo.git", code: 128 },
    });
  });

  it("redacts what a cause that is not an Error holds, however nested", () => {
    const failure = new Error("outer", {
      cause: {
        attempts: [{ stderr: `fatal: ${source}` }, `retry of ${source}`],
        last: { error: new Error(`inner ${source}`, { cause: `root ${source}` }) },
        code: 128,
      },
    });

    const redacted = redactSourceInError({ error: failure, source });

    expect(
      JSON.stringify(redacted, ["cause", "attempts", "stderr", "last", "error"]),
    ).not.toContain(SECRET);
    expect(getErrorChainText(redacted)).not.toContain(SECRET);
    expect(redacted).toMatchObject({
      cause: {
        attempts: [
          { stderr: "fatal: https://***@example.com/team/repo.git" },
          "retry of https://***@example.com/team/repo.git",
        ],
        last: {
          error: {
            message: "inner https://***@example.com/team/repo.git",
            cause: "root https://***@example.com/team/repo.git",
          },
        },
        code: 128,
      },
    });
  });

  it("redacts the property names of a cause that is not an Error", () => {
    const failure = new Error("outer", {
      cause: { [`attempt for ${source}`]: "failed", nested: { [source]: 1 } },
    });

    const redacted = redactSourceInError({ error: failure, source });

    expect(JSON.stringify((redacted as Error).cause)).not.toContain(SECRET);
    expect((redacted as Error).cause).toEqual({
      "attempt for https://***@example.com/team/repo.git": "failed",
      nested: { "https://***@example.com/team/repo.git": 1 },
    });
  });

  it("redacts a String object as a string rather than one property per character", () => {
    const failure = new Error("outer", { cause: new String(`git said ${source}`) });

    expect(redactSourceInError({ error: failure, source })).toMatchObject({
      cause: "git said https://***@example.com/team/repo.git",
    });
  });

  it("treats an object that only claims to be a String as an object", () => {
    const spoof = {
      [Symbol.toStringTag]: "String",
      toString(): string {
        throw new Error("boom");
      },
      stderr: `fatal: ${source}`,
    };

    expect(
      redactSourceInError({ error: new Error("outer", { cause: spoof }), source }),
    ).toMatchObject({ cause: { stderr: "fatal: https://***@example.com/team/repo.git" } });
  });

  it("leaves raw bytes, maps and sets out of the copy of a cause", () => {
    const failure = new Error("outer", {
      cause: {
        stderr: `fatal: ${source}`,
        output: Buffer.from(`raw ${source}`),
        bytes: new Uint8Array([1, 2, 3]),
        buffer: new ArrayBuffer(4),
        headers: new Map([["location", source]]),
        seen: new Set([source]),
        parts: [Buffer.from(source), "kept"],
      },
    });

    const redacted = redactSourceInError({ error: failure, source });

    expect((redacted as Error).cause).toEqual({
      stderr: "fatal: https://***@example.com/team/repo.git",
      parts: ["kept"],
    });
    expect(
      redactSourceInError({ error: new Error("outer", { cause: Buffer.from(source) }), source }),
    ).toMatchObject({ cause: undefined });
  });

  it("stops following a value that is nested too deep", () => {
    let nested: unknown = `deep ${source}`;
    for (let depth = 0; depth < 50; depth++) {
      nested = { nested };
    }

    const redacted = redactSourceInError({ error: new Error("outer", { cause: nested }), source });

    expect(JSON.stringify((redacted as Error).cause)).not.toContain(SECRET);
  });

  it("returns the error itself when the source has nothing to hide", () => {
    const failure = new Error("boom");

    expect(redactSourceInError({ error: failure, source: "org/repo@main" })).toBe(failure);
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
    [
      `git+https://${SECRET}@example.com/team/skills.git`,
      "git+https://example.com/team/skills.git",
    ],
    [`git+http://${SECRET}@example.com/team/skills.git`, "git+http://example.com/team/skills.git"],
    [`git://${SECRET}@example.com/team/skills.git`, "git://example.com/team/skills.git"],
    [
      `git+ssh://deploy:${SECRET}@example.com/team/skills.git`,
      "git+ssh://example.com/team/skills.git",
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
    "git+ssh://git@github.com/org/repo.git",
    // The URL parser reads the host `evil.example` here, not user information.
    "https://evil.example\\@github.com/org/repo",
    // Not a URL any transport accepts; only ever printed, never stored.
    ` https://user:${SECRET}@example.com/team/skills`,
    `user:${SECRET}@example.com/team/skills`,
    // The parser reads host `user` and port 12: nothing precedes an "@" in the authority.
    "https://user:12/rest@example.com/team/skills",
  ])("finds no credentials in %s", (source) => {
    expect(sourceHasCredentials(source)).toBe(false);
    expect(stripSourceCredentials(source)).toBe(source);
  });
});

describe("stripSourceQueryAndFragment", () => {
  it.each([
    ["https://registry.example.com/npm/", "https://registry.example.com/npm/"],
    ["https://registry.example.com/npm/#frag", "https://registry.example.com/npm/"],
    [`https://registry.example.com/npm/?token=${SECRET}`, "https://registry.example.com/npm/"],
    [`https://registry.example.com/npm/?token=${SECRET}#frag`, "https://registry.example.com/npm/"],
    [`https://registry.example.com/npm/#a?token=${SECRET}`, "https://registry.example.com/npm/"],
  ])("cuts %s at its first ? or #", (source, expected) => {
    expect(stripSourceQueryAndFragment(source)).toBe(expected);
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

describe("findOccurrenceRuns", () => {
  it("merges occurrences that overlap or touch into one run", () => {
    // One run, not one entry per occurrence: the cost of masking stays
    // bounded when a periodic secret occurs at every index of a long text.
    expect(findOccurrenceRuns({ text: "a".repeat(1_000_000), secret: "a".repeat(8) })).toEqual([
      { start: 0, end: 1_000_000 },
    ]);
    // Touching: "ab" at 1 and 3.
    expect(findOccurrenceRuns({ text: `x${"ab".repeat(2)}x`, secret: "ab" })).toEqual([
      { start: 1, end: 5 },
    ]);
    // Overlapping: "aba" at 1 and 3.
    expect(findOccurrenceRuns({ text: `x${"ab".repeat(2)}ax`, secret: "aba" })).toEqual([
      { start: 1, end: 6 },
    ]);
  });

  it("keeps occurrences apart from each other as separate runs", () => {
    expect(findOccurrenceRuns({ text: "ab-ab ab", secret: "ab" })).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 5 },
      { start: 6, end: 8 },
    ]);
    expect(findOccurrenceRuns({ text: "none here", secret: "ab" })).toEqual([]);
  });
});
