// What the docs' search looks through: one entry per section of every guide in this language.
import type { APIRoute } from "astro";
import { render } from "astro:content";
import { localeOf, localeParams, path } from "../../../i18n/index.ts";
import { docNav, docsFor, plainMarkdown } from "../../../lib/docs.ts";

export const getStaticPaths = () => localeParams();
export const GET: APIRoute = async ({ params, site }) => {
  const locale = localeOf(params.locale);
  const docs = await docsFor(locale);
  const labels = new Map(docNav(locale, docs).flatMap((g) => g.pages.map((p) => [p.slug, p.label] as const)));
  const out: { page: string; title: string; url: string; text: string }[] = [];
  for (const doc of docs) {
    const { headings } = await render(doc.entry);
    const anchors = headings.filter((h) => h.depth === 2 || h.depth === 3);
    // "#" inside a code sample isn't a heading
    const text = plainMarkdown(doc, site!.origin).replace(/```[\s\S]*?```/g, (c) => c.replace(/^#/gm, " #"));
    text.split(/^#{2,3} .*$/m).forEach((part, i) => {
      const h = i ? anchors[i - 1] : undefined;
      if (i && !h) return;
      out.push({
        page: labels.get(doc.slug) ?? doc.entry.data.title, title: h?.text ?? doc.entry.data.title, url: path(locale, `/docs/${doc.slug}`) + (h ? `/#${h.slug}` : "/"),
        text: part.replace(/\]\([^)]*\)/g, "]").replace(/^\|[ :|-]+\|$|[`*[\]|]|^#+ .*$|^-{3,}$/gm, " ").replace(/\s+/g, " ").trim(),
      });
    });
  }
  return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
};
