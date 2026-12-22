import { describe, expect, it } from "vite-plus/test";

import { rankDocuments, type SearchableDocument } from "./docs-search.js";

function doc(id: string, fields: Partial<SearchableDocument> = {}): SearchableDocument {
  return { id, title: "", headings: "", body: "", ...fields };
}

describe("rankDocuments", () => {
  it("ranks a title match over a heading match over a body match", () => {
    const documents = [
      doc("one", { body: "about widgets" }),
      doc("two", { headings: "about widgets" }),
      doc("three", { title: "about widgets" }),
      doc("four", { body: "something else" }),
    ];

    expect(rankDocuments({ documents, query: "widgets" })).toEqual(["three", "two", "one"]);
  });

  it("matches words of the identifier", () => {
    const documents = [doc("guide/dry-run"), doc("guide/install")];

    expect(rankDocuments({ documents, query: "dry-run" })).toEqual(["guide/dry-run"]);
  });

  it("prefers repeated matches and shorter fields", () => {
    const filler = "text ".repeat(50);
    const documents = [
      doc("long", { body: `widget ${filler}` }),
      doc("repeated", { body: `widget widget widget ${filler}` }),
      doc("short", { body: "widget widget widget" }),
    ];

    expect(rankDocuments({ documents, query: "widget" })).toEqual(["short", "repeated", "long"]);
  });

  it("lets a rare word outweigh a common one", () => {
    const documents = [
      doc("common", { body: "alpha alpha" }),
      doc("rare", { body: "omega other" }),
      doc("other", { body: "alpha other" }),
    ];

    expect(rankDocuments({ documents, query: "alpha omega" })[0]).toBe("rare");
  });

  it("matches whole words regardless of case, in any script", () => {
    const documents = [
      doc("a", { body: "The ÉCLAIR recipe" }),
      doc("b", { body: "設定 ファイル" }),
    ];

    expect(rankDocuments({ documents, query: "éclair" })).toEqual(["a"]);
    expect(rankDocuments({ documents, query: "設定" })).toEqual(["b"]);
    expect(rankDocuments({ documents, query: "rec" })).toEqual([]);
  });

  it("ignores filler words unless the query has nothing else", () => {
    const documents = [
      doc("faq", { headings: "how do I do this" }),
      doc("widgets", { body: "widgets" }),
    ];

    expect(rankDocuments({ documents, query: "How do I use widgets" })).toEqual(["widgets"]);
    expect(rankDocuments({ documents, query: "how do I" })).toEqual(["faq"]);
  });

  it("keeps the given order for equal scores", () => {
    const documents = [doc("b", { body: "widget" }), doc("a", { body: "widget" })];

    expect(rankDocuments({ documents, query: "widget" })).toEqual(["b", "a"]);
  });

  it("returns nothing for a query without words, prototype keys, or no documents", () => {
    const documents = [doc("a", { body: "text" })];

    expect(rankDocuments({ documents, query: "!!!" })).toEqual([]);
    expect(rankDocuments({ documents, query: "constructor __proto__ toString" })).toEqual([]);
    expect(rankDocuments({ documents: [], query: "text" })).toEqual([]);
  });
});
