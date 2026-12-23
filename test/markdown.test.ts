import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseInline, parseMarkdown } from "../web/src/markdown.ts";

const text = (t: string) => ({ type: "text", text: t });

describe("parseInline", () => {
  it("parses bold, italic, strikethrough, code and line breaks", () => {
    assert.deepEqual(parseInline("**a** *b* ~~c~~ `d*e*`\nf"), [
      { type: "strong", children: [text("a")] },
      text(" "),
      { type: "em", children: [text("b")] },
      text(" "),
      { type: "del", children: [text("c")] },
      text(" "),
      { type: "code", text: "d*e*" },
      { type: "br" },
      text("f"),
    ]);
  });

  it("nests emphasis", () => {
    assert.deepEqual(parseInline("**bold *and italic***"), [
      { type: "strong", children: [text("bold "), { type: "em", children: [text("and italic")] }] },
    ]);
  });

  it("leaves arithmetic, snake_case and unclosed markers as text", () => {
    assert.deepEqual(parseInline("2 * 3 * 4"), [text("2 * 3 * 4")]);
    assert.deepEqual(parseInline("use snake_case_names here"), [text("use snake_case_names here")]);
    assert.deepEqual(parseInline("a **b"), [text("a **b")]);
    assert.deepEqual(parseInline("\\*not em\\*"), [text("*not em*")]);
  });

  it("links only http(s) and mailto; other schemes keep just the label", () => {
    assert.deepEqual(parseInline("[docs](https://x.example/a)"), [{ type: "link", href: "https://x.example/a", children: [text("docs")] }]);
    assert.deepEqual(parseInline("[click](javascript:alert(1))"), [text("click")]);
    assert.deepEqual(parseInline("[w](https://w.example/A_(b))"), [{ type: "link", href: "https://w.example/A_(b)", children: [text("w")] }]);
    assert.deepEqual(parseInline("<mailto:a@b.example>"), [{ type: "link", href: "mailto:a@b.example", children: [text("mailto:a@b.example")] }]);
  });

  it("keeps HTML as text", () => {
    assert.deepEqual(parseInline("<img src=x onerror=alert(1)>"), [text("<img src=x onerror=alert(1)>")]);
  });
});

describe("parseMarkdown", () => {
  it("parses headings, paragraphs, rules, quotes and fenced code", () => {
    const blocks = parseMarkdown("## Title\n\nLine one\nline two\n\n---\n\n> quoted\n\n```ts\nconst a = 1;\n\nb();\n```");
    assert.deepEqual(blocks, [
      { type: "heading", level: 2, children: [text("Title")] },
      { type: "paragraph", children: [text("Line one"), { type: "br" }, text("line two")] },
      { type: "hr" },
      { type: "quote", children: [{ type: "paragraph", children: [text("quoted")] }] },
      { type: "code", lang: "ts", text: "const a = 1;\n\nb();" },
    ]);
  });

  it("parses bullet and numbered lists, nested lists and loose items", () => {
    const [list] = parseMarkdown("1. First\n   - sub a\n   - sub b\n2. Second\n\n3. Third\n   continued");
    assert.deepEqual(list, {
      type: "list",
      ordered: true,
      start: 1,
      items: [
        [
          { type: "paragraph", children: [text("First")] },
          { type: "list", ordered: false, start: 1, items: [[{ type: "paragraph", children: [text("sub a")] }], [{ type: "paragraph", children: [text("sub b")] }]] },
        ],
        [{ type: "paragraph", children: [text("Second")] }],
        [{ type: "paragraph", children: [text("Third"), { type: "br" }, text("continued")] }],
      ],
    });
  });

  it("ends a list at a following paragraph and keeps a numbered list's start", () => {
    const blocks = parseMarkdown("3. three\n4. four\n\nAfter.");
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0], { type: "list", ordered: true, start: 3, items: [[{ type: "paragraph", children: [text("three")] }], [{ type: "paragraph", children: [text("four")] }]] });
    assert.deepEqual(blocks[1], { type: "paragraph", children: [text("After.")] });
  });

  it("starts a list right after a paragraph line", () => {
    const blocks = parseMarkdown("Options:\n- a\n- b");
    assert.deepEqual(blocks.map((b) => b.type), ["paragraph", "list"]);
  });

  it("parses GFM tables with alignment, padding short rows", () => {
    const [table] = parseMarkdown("| Plan | Price |\n|:-----|------:|\n| **Pro** | $10 |\n| Free |");
    assert.deepEqual(table, {
      type: "table",
      align: ["left", "right"],
      header: [[text("Plan")], [text("Price")]],
      rows: [
        [[{ type: "strong", children: [text("Pro")] }], [text("$10")]],
        [[text("Free")], []],
      ],
    });
  });

  it("treats an unclosed fence as code to the end", () => {
    assert.deepEqual(parseMarkdown("```\nopen"), [{ type: "code", lang: "", text: "open" }]);
  });
});
