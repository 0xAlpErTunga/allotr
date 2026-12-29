// Docs: src/content/docs/<locale>/<name>.md. A doc missing in a locale is shown in the default locale.
// Order and headings: src/lib/docs.ts.
import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

const docs = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/docs" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
  }),
});

// Legal pages: src/content/legal/<locale>/{privacy,terms,seller-terms}.md (a missing locale falls back to English, like docs).
const legal = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/legal" }),
  schema: z.object({ title: z.string(), description: z.string() }),
});

export const collections = { docs, legal };
