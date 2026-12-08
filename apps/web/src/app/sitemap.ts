import type { MetadataRoute } from "next";

import { SITE_URL, getPosts, latestUpdate } from "@/lib/blog";
import { OPTIONS_BUILDER_META } from "@/lib/sandbox-options-builder";
import { STARTER_TOOL_META } from "@/lib/sandbox-tool-starters";

export const dynamic = "force-static";

/**
 * The last content change to the homepage (apps/web/src/app/(home)). Builds
 * have no git history, so update this by hand when the homepage copy changes.
 */
const HOME_UPDATED = "2026-11-16";

// The docs app (apps/docs) publishes its own sitemap at /docs/sitemap.xml, and
// robots.ts lists both. Each lastModified is the page's real last change, not the build time.
export default function sitemap(): MetadataRoute.Sitemap {
  const posts = getPosts();
  const latestPost = latestUpdate(posts);

  const candidates: string[] = [STARTER_TOOL_META.updated, OPTIONS_BUILDER_META.updated];

  if (latestPost) {
    candidates.push(latestPost);
  }

  const blogUpdated = candidates.sort().at(-1) ?? OPTIONS_BUILDER_META.updated;

  return [
    { url: SITE_URL, lastModified: HOME_UPDATED, changeFrequency: "weekly", priority: 1 },
    { url: `${SITE_URL}/blog`, lastModified: blogUpdated, priority: 0.7 },
    {
      url: `${SITE_URL}/blog/${OPTIONS_BUILDER_META.slug}`,
      lastModified: OPTIONS_BUILDER_META.updated,
      priority: 0.7,
    },
    {
      url: `${SITE_URL}/blog/${STARTER_TOOL_META.slug}`,
      lastModified: STARTER_TOOL_META.updated,
      priority: 0.7,
    },
    ...posts.map((post) => ({
      url: `${SITE_URL}/blog/${post.slug}`,
      lastModified: post.updated,
      priority: 0.6,
    })),
  ];
}
