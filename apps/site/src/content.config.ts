// Docs: src/content/docs/<locale>/<name>.md. A doc missing in a locale is shown in the default locale.
import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

const docs = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/docs" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    order: z.number().default(100),
    // Which heading it appears under on the docs page and in the sidebar.
    group: z.enum(["agents", "sellers", "reference"]).default("reference"),
  }),
});

// Legal pages: src/content/legal/<locale>/{privacy,terms,seller-terms}.md (a missing locale falls back to English, like docs).
const legal = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/legal" }),
  schema: z.object({ title: z.string(), description: z.string() }),
});

export const collections = { docs, legal };
