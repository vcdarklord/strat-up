export default function (eleventyConfig) {
  // Existing hand built pages and assets are copied as they are
  for (const p of ["index.html", "thanks.html", "robots.txt", "llms.txt", "BingSiteAuth.xml", "share-card.png", "images", "brand", "admin"]) {
    eleventyConfig.addPassthroughCopy(p);
  }

  eleventyConfig.addCollection("posts", (api) =>
    api.getFilteredByGlob("blog/posts/*.md").filter((p) => !p.data.draft).sort((a, b) => b.date - a.date)
  );
  eleventyConfig.addCollection("authors", (api) => api.getFilteredByGlob("authors/*.md"));

  eleventyConfig.addFilter("readableDate", (d) =>
    new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" })
  );
  eleventyConfig.addFilter("isoDate", (d) => new Date(d).toISOString().slice(0, 10));
  eleventyConfig.addFilter("byAuthor", (posts, slug) => posts.filter((p) => p.data.author === slug));
  eleventyConfig.addFilter("findAuthor", (authors, slug) => authors.find((a) => a.fileSlug === slug));
  eleventyConfig.addFilter("readingTime", (content) => Math.max(1, Math.round(String(content).replace(/<[^>]+>/g, " ").split(/\s+/).length / 200)));
  eleventyConfig.addFilter("json", (v) => JSON.stringify(v));

  return {
    dir: { input: ".", includes: "_includes", output: "_site" },
    templateFormats: ["md", "njk"],
    markdownTemplateEngine: "njk",
  };
}
