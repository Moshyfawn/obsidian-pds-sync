import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { MemoryVault } from "../vault/memory";
import { LeafletRenderer } from "./leaflet";
import { MarkpubRenderer } from "./markpub";
import { MemoryBlobs, MemoryDocuments, MemoryPublishIndex } from "./memory";
import { createPublisher, type PublishStatus } from "./publisher";
import type { Renderer } from "./renderer";

const PUBLICATION = {
  uri: "at://did:plc:alice/site.standard.publication/3lzyabcdefg22",
  url: "https://alice.example",
};
const text = (s: string) => new TextEncoder().encode(s);

const PHOTO = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 2, 8, 2, 0, 0,
  0,
]);

const renderers: [string, Renderer][] = [
  ["markpub", new MarkpubRenderer()],
  ["leaflet", new LeafletRenderer()],
];

class Note {
  private n = 0;
  visible: string[] = [];
  secret: string[] = [];
  urls: string[] = [];

  constructor(readonly id: string) {}

  pub() {
    const word = `pub${this.id}w${this.n++}`;
    this.visible.push(word);
    return word;
  }

  sec() {
    const word = `sec${this.id}w${this.n++}`;
    this.secret.push(word);
    return word;
  }

  quiet() {
    return `txt${this.id}w${this.n++}`;
  }

  external() {
    const url = `https://external.example/${this.quiet()}`;
    this.urls.push(url);
    return url;
  }
}

type Piece = (note: Note) => string;

const PUBLISHED = ["Posts/Alpha.md", "Posts/Beta.md", "Posts/Notes/Gamma.md"];
const UNPUBLISHED = ["Private/Plans.md", "Journal/Diary.md"];
const name = (path: string) => path.split("/").pop()!.replace(/\.md$/, "");
const target = fc.oneof(fc.constantFrom(...PUBLISHED), fc.constantFrom(...UNPUBLISHED));

const inline: fc.Arbitrary<Piece> = fc.oneof(
  { weight: 6, arbitrary: fc.constant((n: Note) => n.pub()) },
  fc
    .constantFrom("**", "*", "_", "~~", "==", "`")
    .map((mark) => (n: Note) => `${mark}${n.pub()}${mark}`),
  fc.constant((n: Note) => `%%${n.sec()} ${n.sec()}%%`),
  fc.constant((n: Note) => `%%${n.sec()} \`${n.sec()}\` ${n.external()}%%`),
  fc.tuple(target, fc.boolean(), fc.constantFrom("", "#Heading", "#^block")).map(
    ([path, alias, sub]) =>
      (n: Note) =>
        `[[${name(path)}${sub}${alias ? `|${n.pub()}` : ""}]]`,
  ),
  fc.tuple(target, fc.boolean()).map(
    ([path, alias]) =>
      (n: Note) =>
        `![[${path}${alias ? `|${n.quiet()}` : ""}]]`,
  ),
  fc.boolean().map((alt) => (n: Note) => `![[pic.png${alt ? `|${n.quiet()}` : ""}]]`),
  fc.constant((n: Note) => `![${n.quiet()}](pic.png)`),
  fc.tuple(target, fc.boolean()).map(
    ([path, angle]) =>
      (n: Note) =>
        `[${n.pub()}](${angle ? `<${path}>` : path.replaceAll(" ", "%20")})`,
  ),
  fc.constant((n: Note) => `[${n.pub()}](${n.external()})`),
  fc.constant((n: Note) => `<${n.external()}>`),
  fc.constant((n: Note) => n.external()),
  fc.constant((n: Note) => `<span>${n.pub()}</span><br>`),
  fc.constant((n: Note) => `\\*${n.pub()}\\*`),
);

const line = fc
  .array(inline, { minLength: 1, maxLength: 5 })
  .map((pieces) => (n: Note) => pieces.map((p) => p(n)).join(" "));
const blockId = fc.boolean().map((id) => (n: Note) => (id ? ` ^${n.sec()}` : ""));

interface Item {
  depth: number;
  marker: string;
  text: Piece;
}

const listItems = fc.array(
  fc.record({
    depth: fc.nat({ max: 2 }),
    marker: fc.constantFrom("-", "*", "1.", "2)", "- [ ]", "- [x]"),
    text: line,
  }),
  { minLength: 1, maxLength: 5 },
);

const block: fc.Arbitrary<Piece> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.tuple(fc.array(line, { minLength: 1, maxLength: 3 }), blockId).map(
      ([lines, id]) =>
        (n: Note) =>
          `${lines.map((l) => l(n)).join("\n")}${id(n)}`,
    ),
  },
  fc.tuple(fc.integer({ min: 1, max: 6 }), line).map(
    ([level, piece]) =>
      (n: Note) =>
        `${"#".repeat(level)} ${piece(n)}`,
  ),
  fc.tuple(line, fc.constantFrom("===", "---")).map(
    ([piece, rule]) =>
      (n: Note) =>
        `${piece(n)}\n${rule}`,
  ),
  listItems.map((items: Item[]) => (n: Note) => {
    let depth = 0;
    return items
      .map((item, i) => {
        depth = i === 0 ? 0 : Math.min(item.depth, depth + 1);
        return `${"  ".repeat(depth * 2)}${item.marker} ${item.text(n)}`;
      })
      .join("\n");
  }),
  fc
    .array(line, { minLength: 1, maxLength: 3 })
    .map((lines) => (n: Note) => lines.map((l) => `> ${l(n)}`).join("\n>\n")),
  fc
    .tuple(
      fc.constantFrom("note", "warning", "tip"),
      fc.boolean(),
      fc.array(line, { maxLength: 2 }),
    )
    .map(
      ([type, title, lines]) =>
        (n: Note) =>
          [`> [!${type}]${title ? ` ${n.pub()}` : ""}`, ...lines.map((l) => `> ${l(n)}`)].join(
            "\n",
          ),
    ),
  fc
    .tuple(
      fc.constantFrom("```", "~~~", "````"),
      fc.constantFrom("", "js", "md"),
      fc.boolean(),
      fc.boolean(),
    )
    .map(([fence, lang, quoted, percent]) => (n: Note) => {
      const prefix = quoted ? "> " : "";
      const body = percent ? `%% ${n.pub()} %%` : `const x = "${n.pub()}";`;
      return [`${fence}${lang}`, body, n.pub(), fence].map((l) => prefix + l).join("\n");
    }),
  fc
    .boolean()
    .map(
      (fenced) => (n: Note) =>
        fenced
          ? `%%\n${n.sec()}\n\`\`\`\n${n.sec()}\n\`\`\`\n${n.sec()}\n%%`
          : `%%\n${n.sec()}\n\n${n.sec()} ${n.external()}\n%%`,
    ),
  fc.boolean().map((oneLine) => (n: Note) => (oneLine ? `$$ ${n.pub()} $$` : `$$\n${n.pub()}\n$$`)),
  fc
    .integer({ min: 1, max: 3 })
    .map(
      (rows) => (n: Note) =>
        [
          `| ${n.pub()} | ${n.pub()} |`,
          "| --- | :-: |",
          ...Array.from({ length: rows }, () => `| ${n.pub()} | ${n.pub()} |`),
        ].join("\n"),
    ),
  fc.constant(() => "***"),
  fc.constant((n: Note) => {
    const label = n.quiet();
    return `${n.pub()}[^${label}]\n\n[^${label}]: ${n.pub()}`;
  }),
  fc.tuple(target, fc.boolean()).map(([path, used]) => (n: Note) => {
    const label = n.quiet();
    return `${used ? `See [${n.pub()}][${label}].\n\n` : ""}[${label}]: ${path.replaceAll(" ", "%20")}`;
  }),
);

const frontmatter = fc.record({
  title: fc.boolean(),
  description: fc.boolean(),
  tags: fc.boolean(),
  slug: fc.boolean(),
  unmapped: fc.nat({ max: 3 }),
  aliases: fc.boolean(),
});

const post = fc.record({
  front: frontmatter,
  blocks: fc.array(block, { minLength: 1, maxLength: 10 }),
  unclosed: fc.boolean(),
});

const SECRET_KEYS = ["mood", "contact_secret", "rating_secret"];

type Post = {
  front: {
    title: boolean;
    description: boolean;
    tags: boolean;
    slug: boolean;
    unmapped: number;
    aliases: boolean;
  };
  blocks: Piece[];
  unclosed: boolean;
};

function writeNote(n: Note, { front, blocks, unclosed }: Post, published: boolean) {
  const yaml = [`atproto_publish: ${published}`];
  if (front.title) yaml.push(`title: Title ${n.pub()}`);
  if (front.description) yaml.push(`description: About ${n.pub()}`);
  if (front.tags) yaml.push(`tags: [${n.pub()}]`);
  if (front.slug) yaml.push(`slug: slug-${n.quiet()}`);
  for (const key of SECRET_KEYS.slice(0, front.unmapped)) yaml.push(`${key}: ${n.sec()}`);
  if (front.aliases) yaml.push(`aliases: [${n.sec()}]`);
  const body = blocks.map((b) => b(n)).join("\n\n");
  return `---\n${yaml.join("\n")}\n---\n${body}${unclosed ? `\n\nTrailing %%${n.sec()}\n${n.sec()}` : ""}\n`;
}

const vaults = fc.record({
  published: fc.tuple(post, post, post),
  unpublished: fc.tuple(post, post),
});

describe.each(renderers)("publication privacy (%s)", (_name, renderer) => {
  test("generated notes never leak comments, block ids, unmapped frontmatter, other notes or links to unpublished notes", async () => {
    await fc.assert(
      fc.asyncProperty(vaults, async ({ published, unpublished }) => {
        const vault = new MemoryVault();
        const notes = new Map<string, Note>();
        for (const [i, path] of PUBLISHED.entries()) {
          notes.set(path, new Note(`p${i}`));
          await vault.write(path, text(writeNote(notes.get(path)!, published[i], true)));
        }
        for (const [i, path] of UNPUBLISHED.entries()) {
          notes.set(path, new Note(`u${i}`));
          await vault.write(path, text(writeNote(notes.get(path)!, unpublished[i], false)));
        }
        await vault.write("pic.png", PHOTO);
        const documents = new MemoryDocuments();
        const index = new MemoryPublishIndex();
        const publisher = createPublisher(
          { vault, files: vault, documents, index, renderer, blobs: new MemoryBlobs() },
          { publication: PUBLICATION, parseYaml: (yaml) => Bun.YAML.parse(yaml) },
        );
        await publisher.reconcile();
        publisher.dispose();

        const entries = await index.entries();
        const urls = new Set(entries.map((e) => e.url));
        expect(documents.records.size).toBe(PUBLISHED.length);
        for (const { rkey, path } of entries) {
          const output = JSON.stringify(documents.records.get(rkey));
          const own = notes.get(path)!;
          const others = [...notes.values()].filter((n) => n !== own);
          for (const word of [
            ...own.secret,
            ...others.flatMap((n) => [...n.secret, ...n.visible]),
          ]) {
            expect(output).not.toContain(word);
          }
          for (const word of own.visible) expect(output).toContain(word);
          for (const key of [...SECRET_KEYS, "aliases", "atproto_publish", "[["])
            expect(output).not.toContain(key);
          expect(output).not.toMatch(/(Plans|Diary)(\.md|%20|\))/);
          const linked = (output.match(/https?:\/\/[^\s"'<>()\]\\]+/g) ?? []).filter(
            (u) => !u.startsWith(MemoryBlobs.URL),
          );
          for (const url of linked) expect(urls.has(url) || own.urls.includes(url)).toBe(true);
        }
      }),
      { numRuns: Number(process.env.FC_RUNS ?? 100) },
    );
  });
});

const PICTURES = `---
atproto_publish: true
cover: "[[cover.png]]"
---
![[photo.png|A photo]]

![[huge.png]]

![](attachments/photo.png)
`;

type Ref = { $type: "blob"; ref: { $link: string }; mimeType: string; size: number };

function blobRefs(value: unknown): Ref[] {
  if (!value || typeof value !== "object") return [];
  if ((value as Ref).$type === "blob") return [value as Ref];
  return Object.values(value).flatMap(blobRefs);
}

async function publish(vault: MemoryVault, renderer: Renderer, blobs: MemoryBlobs) {
  const documents = new MemoryDocuments();
  const statuses: PublishStatus[] = [];
  const publisher = createPublisher(
    { vault, files: vault, documents, index: new MemoryPublishIndex(), renderer, blobs },
    { publication: PUBLICATION, parseYaml: (yaml) => Bun.YAML.parse(yaml) },
  );
  publisher.onStatus((status) => statuses.push(status));
  await publisher.reconcile();
  publisher.dispose();
  return { records: [...documents.records.values()], status: statuses.at(-1) };
}

describe.each(renderers)("publication images (%s)", (kind, renderer) => {
  test("embeds and the cover render from uploaded blobs, and an oversized image is skipped", async () => {
    const vault = new MemoryVault();
    await vault.write("Posts/Pictures.md", text(PICTURES));
    await vault.write("cover.png", new Uint8Array([1, 2, 3]));
    await vault.write("attachments/photo.png", PHOTO);
    await vault.write("huge.png", new Uint8Array(200));
    const blobs = new MemoryBlobs({ limit: 100 });

    const { records, status } = await publish(vault, renderer, blobs);

    expect(records).toHaveLength(1);
    const [record] = records;
    const cover = record.coverImage as Ref;
    expect(cover.ref.$link).toBe("bafkreiadsbmmn4waznesyuz3bjgrj33xzqhxrk6mz3ksq7meugrachh3qe");
    expect(cover.mimeType).toBe("image/png");
    const refs = blobRefs(record);
    for (const ref of refs) expect(blobs.uploads.get(ref.ref.$link)?.mimeType).toBe(ref.mimeType);
    const photo = refs.find((ref) => ref.size === PHOTO.length);
    expect(photo).toBeDefined();
    if (kind === "leaflet") {
      const blocks = (
        record.content as { pages: { blocks: { block: Record<string, unknown> }[] }[] }
      ).pages[0].blocks;
      const images = blocks
        .map((b) => b.block)
        .filter((b) => b.$type === "pub.leaflet.blocks.image");
      expect(images.map((b) => [b.alt, (b.image as Ref).ref.$link, b.aspectRatio])).toEqual([
        ["A photo", photo!.ref.$link, { width: 3, height: 2 }],
        [undefined, photo!.ref.$link, { width: 3, height: 2 }],
      ]);
    } else expect(JSON.stringify(record.content)).toContain(blobs.url(photo!));
    expect(refs.some((ref) => ref.size === 200)).toBe(false);
    expect(status).toEqual({
      state: "idle",
      published: 1,
      skipped: [{ path: "Posts/Pictures.md", reason: "image too large", image: "huge.png" }],
    });
  });
});

test("a note over the record limit is never cut: markpub moves it to a textBlob, Leaflet skips it", async () => {
  const body = Array.from(
    { length: 6000 },
    (_, i) => `Paragraph ${i} ${"lorem ipsum ".repeat(10)}`,
  ).join("\n\n");
  const vault = new MemoryVault();
  await vault.write("Long.md", text(`---\natproto_publish: true\n---\n${body}\n`));
  const blobs = new MemoryBlobs();

  const markpub = await publish(vault, new MarkpubRenderer(), blobs);
  expect(markpub.status).toEqual({ state: "idle", published: 1, skipped: [] });
  const [record] = markpub.records;
  expect(new TextEncoder().encode(JSON.stringify(record)).length).toBeLessThan(1_000_000);
  const textBlock = (record.content as { text: { markdown: string; textBlob: Ref } }).text;
  expect(textBlock.textBlob.mimeType).toBe("text/markdown");
  expect(body.startsWith(textBlock.markdown.replace(/\s*…$/, ""))).toBe(true);
  expect(new TextDecoder().decode(blobs.uploads.get(textBlock.textBlob.ref.$link)?.bytes)).toBe(
    body.trim(),
  );

  const leaflet = await publish(vault, new LeafletRenderer(), new MemoryBlobs());
  expect(leaflet.records).toHaveLength(0);
  expect(leaflet.status).toEqual({
    state: "idle",
    published: 0,
    skipped: [{ path: "Long.md", reason: "too long" }],
  });
});

test("unticking atproto_publish removes the post on the next reconcile and keeps the others", async () => {
  const vault = new MemoryVault();
  const note = (flag: boolean) => text(`---\natproto_publish: ${flag}\n---\nHello\n`);
  await vault.write("Posts/Alpha.md", note(true));
  await vault.write("Posts/Beta.md", note(true));
  const documents = new MemoryDocuments();
  const publisher = createPublisher(
    {
      vault,
      files: vault,
      documents,
      index: new MemoryPublishIndex(),
      renderer: new MarkpubRenderer(),
      blobs: new MemoryBlobs(),
    },
    { publication: PUBLICATION, parseYaml: (yaml) => Bun.YAML.parse(yaml) },
  );
  await publisher.reconcile();
  expect([...documents.records.values()].map((r) => r.path)).toEqual(["/alpha", "/beta"]);

  await vault.write("Posts/Alpha.md", note(false));
  await publisher.reconcile();
  publisher.dispose();
  expect([...documents.records.values()].map((r) => r.path)).toEqual(["/beta"]);
  expect(await publisher.publicUrl("Posts/Alpha.md")).toBeNull();
});
