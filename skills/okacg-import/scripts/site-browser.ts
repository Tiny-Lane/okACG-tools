import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import type { Site, SiteOptions } from "./sites.ts";
// Each site has its own optional persistent profile. The CLI never imports browser credentials.
export async function withSiteBrowser<T>(
  ref: Site,
  o: SiteOptions,
  run: (ctx: BrowserContext) => Promise<T>,
) {
  const { launch } = await import("./gallery-browser.ts");
  const profile = o.keepLogin
    ? join(homedir(), ".okacg-import", ref.site + "-browser")
    : await mkdtemp(join(tmpdir(), "okacg-" + ref.site + "-"));
  let ctx: BrowserContext | undefined;
  try {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    ctx = await launch(profile);
    return await run(ctx);
  } finally {
    await ctx?.close().catch(() => {});
    if (!o.keepLogin)
      await rm(profile, { force: true, recursive: true, maxRetries: 3 });
  }
}
