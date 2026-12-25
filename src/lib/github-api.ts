import { stripControlCharacters } from "../utils/control-characters.js";
import { printToStderr } from "../utils/logger.js";
import { truncateText } from "../utils/truncate.js";
import { isRecord } from "../utils/type-guards.js";

/**
 * The part of GitHub's REST API client rulesync needs: one `GET` over the
 * built-in `fetch`. `GitHubClient` owns the endpoints, the response shapes and
 * the wording of the errors.
 */

export const GITHUB_API_BASE_URL = "https://api.github.com";

/** The limit the Fetch standard sets when it follows redirects itself. */
const MAX_REDIRECTS = 20;

/**
 * The most bytes read of a response, counted after decompression: a small gzip
 * body can expand a thousandfold. The largest answer GitHub gives is the tree
 * of a repository, up to 100,000 entries; a file is at most 10MB here, or 14MB
 * as base64.
 */
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** The same for a failed response, which is read only for its message. */
export const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;

const MAX_ERROR_MESSAGE_LENGTH = 2_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * A segment of an API path: a fixed part of the endpoint, or a value from
 * outside, whose `name` tells the user which one was refused.
 */
export type GitHubApiPathSegment = string | { name: string; value: string };

/**
 * A request GitHub answered with anything but a success status, or one that got
 * no answer at all, which is reported as status 500. `message` is empty when the response
 * says nothing about the reason.
 */
export class GitHubRequestError extends Error {
  public readonly status: number;

  constructor(params: { message: string; status: number; cause?: unknown }) {
    super(
      truncateText({
        text: params.message,
        maxLength: MAX_ERROR_MESSAGE_LENGTH,
        suffix: "…(truncated)",
      }),
      { cause: params.cause },
    );
    this.name = "GitHubRequestError";
    this.status = params.status;
  }
}

/**
 * Percent-encode a value from outside as one segment of an API path. Everything but the
 * unreserved characters of RFC 3986 is encoded, `/` included, so a value can
 * add neither a segment nor a query string.
 *
 * Encoding leaves dots alone, and a URL parser resolves a segment that is
 * exactly `.` or `..` (an empty one goes missing just the same), which would
 * send the request, token included, to another endpoint. No owner, repository
 * or ref has such a name, so these are refused.
 */
function encodePathSegment(segment: GitHubApiPathSegment): string {
  if (typeof segment === "string") {
    return segment;
  }
  const { name, value } = segment;
  if (value === "" || value === "." || value === "..") {
    throw new Error(`The ${name} ${JSON.stringify(value)} cannot be used in a GitHub API request`);
  }
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function buildPath(params: {
  segments: readonly GitHubApiPathSegment[];
  query?: Readonly<Record<string, string | number | undefined>>;
}): string {
  const path = params.segments.map((segment) => `/${encodePathSegment(segment)}`).join("");
  const query = Object.entries(params.query ?? {})
    .flatMap(([name, value]) =>
      value === undefined ? [] : [`${name}=${encodeURIComponent(value)}`],
    )
    .join("&");
  return query === "" ? path : `${path}?${query}`;
}

function buildHeaders(params: { token?: string; raw?: boolean }): Record<string, string> {
  const headers: Record<string, string> = {
    accept: `application/vnd.github.v3${params.raw ? ".raw" : "+json"}`,
    "user-agent": "rulesync",
  };
  if (!params.token) {
    return headers;
  }

  const token = params.token.replace(/^(?:token|bearer) +/i, "");
  // Three dot-separated parts are a JSON Web Token.
  headers["authorization"] = `${token.split(".").length === 3 ? "bearer" : "token"} ${token}`;
  try {
    new Headers(headers);
  } catch {
    // `fetch` would refuse the header too, quoting the token in its error.
    throw new Error("The GitHub token contains characters that an HTTP header cannot carry");
  }
  return headers;
}

/** Where a redirect leads, refused when it is no place to send the request. */
function resolveRedirect(params: { url: string; location: string }): URL {
  const target = URL.canParse(params.location, params.url)
    ? new URL(params.location, params.url)
    : undefined;
  const isSecureEnough =
    target?.protocol === "https:" ||
    (target?.protocol === "http:" && new URL(params.url).protocol === "http:");
  if (!target || !isSecureEnough || target.username !== "" || target.password !== "") {
    // The location is not quoted: it may carry credentials.
    throw new Error("GitHub redirected the request to an invalid or insecure URL");
  }
  return target;
}

/**
 * `response` with a body that fails once it is over the limit, however it is
 * read afterwards.
 */
function limitBody(response: Response): Response {
  if (response.body === null) {
    return response;
  }
  const maxBytes = response.ok ? MAX_RESPONSE_BYTES : MAX_ERROR_RESPONSE_BYTES;
  let bytes = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        controller.error(new Error(`The response is larger than ${maxBytes / 1024 / 1024}MB`));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  const { status, headers } = response;
  return new Response(response.body.pipeThrough(limiter), { status, headers });
}

/** Refuse a part of a body: no range is ever asked for, so it would pass for the whole. */
async function assertNotPartial(response: Response): Promise<void> {
  if (response.status === 206) {
    // An unread body would keep the connection, and with it the process, open.
    await response.body?.cancel();
    throw new Error("GitHub answered with only a part of the content");
  }
}

/**
 * `fetch` with the redirects followed here instead of by the runtime, so that
 * the token stays with the origin it was meant for on every runtime. A renamed
 * repository answers with a redirect to the same origin.
 */
async function fetchFollowingRedirects(params: {
  url: string;
  headers: Record<string, string>;
}): Promise<Response> {
  let { url, headers } = params;
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, { headers, redirect: "manual" });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      return response;
    }
    await response.body?.cancel();
    if (redirects === MAX_REDIRECTS) {
      throw new Error("redirect count exceeded");
    }
    const target = resolveRedirect({ url, location });
    if (target.origin !== new URL(url).origin) {
      const { authorization: _authorization, ...rest } = headers;
      headers = rest;
    }
    url = target.href;
  }
}

/** A raw file can itself contain JSON. Only unwrap a GitHub file response. */
function decodeFileResponse(bytes: Buffer): Buffer {
  try {
    const data: unknown = JSON.parse(bytes.toString("utf8"));
    if (
      isRecord(data) &&
      data["type"] === "file" &&
      data["encoding"] === "base64" &&
      typeof data["content"] === "string"
    ) {
      return Buffer.from(data["content"], "base64");
    }
  } catch {
    // Invalid JSON is still a valid skill asset.
  }
  return bytes;
}

/**
 * Read skill assets as bytes. Otherwise use the content type to read JSON or text. JSON that
 * does not parse is returned as text. `undefined` is a body that is neither, or
 * a response defined to have none, which is not the same as an empty file.
 */
async function readBody(response: Response, fileSize?: number): Promise<unknown> {
  if (response.status === 204 || response.status === 205) {
    return undefined;
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const mediaType = contentType.split(";", 1)[0]?.trim() ?? "";

  if (fileSize !== undefined) {
    const bytes = Buffer.from(await response.arrayBuffer());
    // A matching size means we already have the raw asset, even if its JSON
    // looks exactly like a base64 contents response.
    if (bytes.length === fileSize || mediaType !== "application/json") return bytes;
    return decodeFileResponse(bytes);
  }

  if (mediaType === "application/json") {
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  // `application/octet-stream` is binary whatever charset it claims.
  const isText =
    mediaType === "" ||
    mediaType.startsWith("text/") ||
    (mediaType !== "application/octet-stream" &&
      /;\s*charset="?utf-8"?\s*(?:;|$)/.test(contentType));
  if (isText) {
    return response.text();
  }

  await response.body?.cancel();
  return undefined;
}

/** What a failed response says about the reason, in GitHub's words if any. */
function describeFailure(params: { status: number; body: unknown }): string {
  const { status, body } = params;
  if (status === 304) {
    return "Not modified";
  }
  if (typeof body === "string") {
    return body;
  }
  if (isRecord(body) && typeof body["message"] === "string") {
    return body["message"];
  }
  return body === undefined ? "Unknown error" : `Unknown error: ${JSON.stringify(body)}`;
}

/** A failed `fetch` says only "fetch failed" and keeps the reason in its cause. */
function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) {
    return "Unknown Error";
  }
  return error instanceof TypeError && error.cause instanceof Error
    ? error.cause.message
    : error.message;
}

async function send(params: {
  url: string;
  headers: Record<string, string>;
  fileSize?: number;
}): Promise<{
  body: unknown;
  requestId: string | null;
  error?: GitHubRequestError;
}> {
  try {
    const response = limitBody(await fetchFollowingRedirects(params));
    await assertNotPartial(response);
    const { status } = response;
    const requestId = response.headers.get("x-github-request-id");
    if (response.ok) {
      return { body: await readBody(response, params.fileSize), requestId };
    }
    // The status is worth reporting even when the body cannot be read.
    const body = await readBody(response).catch(() => "");
    return {
      body,
      requestId,
      error: new GitHubRequestError({ message: describeFailure({ status, body }), status }),
    };
  } catch (error) {
    return {
      body: undefined,
      requestId: null,
      error: new GitHubRequestError({
        message: describeNetworkError(error),
        status: 500,
        cause: error,
      }),
    };
  }
}

/**
 * Send a `GET` request to the GitHub API and return the body of the response:
 * parsed JSON, or a string for anything textual. The caller checks its shape.
 *
 * A request that fails is reported on stderr with its path, status and request
 * ID, which the error thrown for it does not carry.
 */
export async function requestGitHubApi(params: {
  baseUrl: string;
  token?: string;
  /** The segments of the path. A value from outside is given with its name. */
  segments: readonly GitHubApiPathSegment[];
  query?: Readonly<Record<string, string | number | undefined>>;
  /** Request a raw file. Pass its listed size to read a skill asset as bytes. */
  raw?: boolean | { fileSize: number };
}): Promise<unknown> {
  const { baseUrl, token, segments, query, raw } = params;
  const path = buildPath({ segments, query });
  const headers = buildHeaders({ token, raw: Boolean(raw) });

  const startedAt = Date.now();
  const { body, requestId, error } = await send({
    url: `${baseUrl}${path}`,
    headers,
    fileSize: typeof raw === "object" ? raw.fileSize : undefined,
  });
  if (error) {
    const id = stripControlCharacters(requestId || "UNKNOWN");
    printToStderr(`GET ${path} - ${error.status} with id ${id} in ${Date.now() - startedAt}ms`);
    throw error;
  }
  return body;
}
