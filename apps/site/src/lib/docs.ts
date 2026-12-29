// The docs' table of contents, in one place: which pages there are, in which order and under which heading. A page's text is
// src/content/docs/<locale>/<slug>.md; one that isn't translated comes in the default locale (with a fallback flag).
import { getCollection, type CollectionEntry } from "astro:content";
import { defaultLocale, path, type Locale } from "../i18n/index.ts";
import { docsUi, type DocsUi } from "../i18n/docs.ts";
import type { IconName } from "../components/kit/Icon.astro";

export type DocItem = { slug: string; entry: CollectionEntry<"docs">; fallback: boolean };
type GroupKey = keyof DocsUi["groups"];

export const DOC_GROUPS: { key: GroupKey; icon: IconName; pages: string[] }[] = [
  { key: "agents", icon: "agent", pages: ["agents", "agents/connect", "agents/limits", "agents/safeguards", "agents/tools", "pro", "agents/fees"] },
  { key: "sellers", icon: "receipt", pages: ["sellers", "sellers/no-code", "sellers/server", "sellers/directory", "sellers/fees", "sellers/webhooks", "sellers/errors"] },
  { key: "reference", icon: "code", pages: ["developers", "facilitator-api", "spend-controller", "networks"] },
  { key: "help", icon: "shield", pages: ["security", "troubleshooting"] },
];

export async function docsFor(locale: Locale): Promise<DocItem[]> {
  const all = await getCollection("docs");
  const slugs = DOC_GROUPS.flatMap((g) => g.pages);
  const forgotten = all.find((e) => !slugs.includes(e.id.split("/").slice(1).join("/")));
  if (forgotten) throw new Error(`${forgotten.id} isn't in DOC_GROUPS (src/lib/docs.ts), so nobody could find it`);
  return slugs.flatMap((slug) => {
    const own = all.find((e) => e.id === `${locale}/${slug}`);
    const entry = own ?? all.find((e) => e.id === `${defaultLocale}/${slug}`);
    return entry ? [{ slug, entry, fallback: !own }] : [];
  });
}

export type NavPage = { slug: string; label: string; href?: string }; // no href: planned, only shown with DOCS_PLANNED=1
export type NavGroup = { key: GroupKey; icon: IconName; label: string; pages: NavPage[] };

/** The sidebar. DOCS_PLANNED=1 also lists the pages that aren't written yet (for looking at the structure, never for the live site). */
export function docNav(locale: Locale, docs: DocItem[]): NavGroup[] {
  const ui = docsUi(locale);
  const planned = process.env.DOCS_PLANNED === "1";
  return DOC_GROUPS.map((g) => ({
    key: g.key, icon: g.icon, label: ui.groups[g.key],
    pages: g.pages.flatMap((slug) => {
      const doc = docs.find((x) => x.slug === slug);
      const label = ui.pages[slug] ?? doc?.entry.data.title ?? slug;
      return doc ? [{ slug, label, href: path(locale, `/docs/${slug}`) }] : planned ? [{ slug, label }] : [];
    }),
  })).filter((g) => g.pages.length);
}

/** A page as plain Markdown, for people who paste it into their AI tool: without the HTML around steps, tabs and notes. */
export function plainMarkdown(doc: DocItem, origin: string): string {
  const body = (doc.entry.body ?? "")
    .replace(/<a id="[^"]*"><\/a>\n+/g, "")
    .replace(/<div data-label="([^"]+)">/g, "**$1**")
    .replace(/<li data-from="([^"]+)" data-to="([^"]+)">/g, "<li>$1 → $2: ")
    .replace(/<li>/g, "- ")
    .replace(/<\/?(?:b|strong)>/g, "**").replace(/<\/?code>/g, "`")
    .replace(/<\/?(?:div|ol|ul|li|p|span)\b[^>]*>/g, "")
    .replace(/\]\(\//g, `](${origin}/`)
    .replace(/\n{3,}/g, "\n\n");
  return `# ${doc.entry.data.title}\n\n${doc.entry.data.description}\n\n${body.trim()}\n`;
}
