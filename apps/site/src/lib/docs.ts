// Belge listesi: her dil için, o dilde olmayan belge varsayılan dildeki haliyle (fallback işaretiyle).
import { getCollection, type CollectionEntry } from "astro:content";
import { defaultLocale, type Locale } from "../i18n/index.ts";

export type DocItem = { slug: string; entry: CollectionEntry<"docs">; fallback: boolean };

export async function docsFor(locale: Locale): Promise<DocItem[]> {
  const all = await getCollection("docs");
  const slugs = [...new Set(all.map((e) => e.id.split("/").slice(1).join("/")))];
  const items: DocItem[] = [];
  for (const slug of slugs) {
    const own = all.find((e) => e.id === `${locale}/${slug}`);
    const base = all.find((e) => e.id === `${defaultLocale}/${slug}`);
    const entry = own ?? base;
    if (entry) items.push({ slug, entry, fallback: !own });
  }
  return items.sort((a, b) => a.entry.data.order - b.entry.data.order || a.slug.localeCompare(b.slug));
}
