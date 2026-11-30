// Belgeler: src/content/docs/<dil>/<ad>.md. Bir dilde olmayan belge varsayılan dildeki haliyle gösterilir.
import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

const docs = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/docs" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    order: z.number().default(100),
  }),
});

export const collections = { docs };
