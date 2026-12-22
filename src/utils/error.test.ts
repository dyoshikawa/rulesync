import { describe, expect, it } from "vite-plus/test";

import { formatError } from "./error.js";
import * as v from "./valibot.js";

describe("formatError", () => {
  it("should format a single validation error without path", () => {
    const schema = v.string();
    const result = v.safeParse(schema, 123);

    expect(result.success).toBe(false);
    if (!result.success) {
      const formatted = formatError(result.error);
      expect(formatted).toBe("Invalid input: expected string, received number");
    }
  });

  it("should format a single validation error with path", () => {
    const schema = v.object({
      name: v.string(),
      age: v.number(),
    });
    const result = v.safeParse(schema, { name: "John", age: "30" });

    expect(result.success).toBe(false);
    if (!result.success) {
      const formatted = formatError(result.error);
      expect(formatted).toBe("Invalid input: age: expected number, received string");
    }
  });

  it("should format multiple validation errors", () => {
    const schema = v.object({
      name: v.string(),
      age: v.number(),
      count: v.number(),
    });
    const result = v.safeParse(schema, { name: 123, age: "30", count: "invalid" });

    expect(result.success).toBe(false);
    if (!result.success) {
      const formatted = formatError(result.error);
      expect(formatted).toBe(
        "Invalid input: name: expected string, received number; age: expected number, received string; count: expected number, received string",
      );
    }
  });

  it("should format nested path errors", () => {
    const schema = v.object({
      user: v.object({
        profile: v.object({
          email: v.string(),
        }),
      }),
    });
    const result = v.safeParse(schema, { user: { profile: { email: 123 } } });

    expect(result.success).toBe(false);
    if (!result.success) {
      const formatted = formatError(result.error);
      expect(formatted).toBe("Invalid input: user.profile.email: expected string, received number");
    }
  });

  it("should handle enum validation errors", () => {
    const schema = v.picklist(["foo", "bar"]);
    const result = v.safeParse(schema, "baz");

    expect(result.success).toBe(false);
    if (!result.success) {
      const formatted = formatError(result.error);
      expect(formatted).toBe('Invalid input: expected "foo" | "bar"');
    }
  });

  it("should format standard Error with name and message", () => {
    const error = new Error("Something went wrong");
    const formatted = formatError(error);
    expect(formatted).toBe("Error: Something went wrong");
  });

  it("should format custom Error subclass with name and message", () => {
    class CustomError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "CustomError";
      }
    }
    const error = new CustomError("Custom error occurred");
    const formatted = formatError(error);
    expect(formatted).toBe("CustomError: Custom error occurred");
  });

  it("should convert string to string", () => {
    const formatted = formatError("Simple error string");
    expect(formatted).toBe("Simple error string");
  });

  it("should convert number to string", () => {
    const formatted = formatError(42);
    expect(formatted).toBe("42");
  });

  it("should convert null to string", () => {
    const formatted = formatError(null);
    expect(formatted).toBe("null");
  });

  it("should convert undefined to string", () => {
    const formatted = formatError(undefined);
    expect(formatted).toBe("undefined");
  });

  it("should convert object to string", () => {
    const formatted = formatError({ foo: "bar" });
    expect(formatted).toBe("[object Object]");
  });

  it("should bound a list of issues, which is sized by the input rather than by rulesync", () => {
    const error = new v.SchemaError(
      Array.from({ length: 500 }, (_, index) => ({
        path: ["items", index],
        message: "x".repeat(200),
      })),
    );

    const formatted = formatError(error);

    expect(formatted.length).toBeLessThan(2_500);
    expect(formatted).toMatch(/…\(truncated\)$/);
  });

  it("should strip what reorders or escapes out of an ordinary error message", () => {
    // A YAML parser quotes the offending source line verbatim, so an ESC or a
    // bidirectional override in a source file reaches the failure document.
    const formatted = formatError(new Error("bad indentation at a\u001b[31mb\u202ec"));

    expect(formatted).toBe("Error: bad indentation at a[31mbc");
  });

  it("should keep the line breaks of a message written over several lines", () => {
    const formatted = formatError(new Error("lock held by pid 42\nsince 10:00"));

    expect(formatted).toBe("Error: lock held by pid 42\nsince 10:00");
  });

  it("should bound an error message quoting a line as long as the file", () => {
    const formatted = formatError(new Error("x".repeat(50_000)));

    expect(formatted.length).toBeLessThan(8_100);
    expect(formatted).toMatch(/…\(truncated\)$/);
  });

  it("should bound and strip a thrown value that is not an Error", () => {
    const formatted = formatError(`plain \u202e${"y".repeat(50_000)}`);

    expect(formatted.length).toBeLessThan(8_100);
    expect(formatted.startsWith("plain y")).toBe(true);
  });

  it("should strip what reorders or escapes out of an issue", () => {
    // Both the path and a custom message can come from an untrusted document.
    const error = new v.SchemaError([
      { path: ["a\u001b[31m\u202eb"], message: "left\u202e right\n next" },
    ]);

    expect(formatError(error)).toBe('Invalid input: ["a\\u001b[31mb"]: left right next');
  });
});
