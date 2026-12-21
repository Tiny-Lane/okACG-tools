import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { temporaryRoot } from "./temporary.ts";
import {
  chromium,
  type BrowserContext,
  type Page,
  type Download,
} from "playwright-core";
import {
  galleryLink,
  galleryWork,
  type Gallery,
  type GalleryOptions,
  type GalleryWork,
} from "./gallery.ts";

// Only use a browser opened for this tool. Sign-in and all purchase decisions stay on the site.
export async function launch(profile: string) {
  for (const channel of ["msedge", "chrome", undefined]) {
    try {
      return await chromium.launchPersistentContext(profile, {
        channel,
        headless: false,
        acceptDownloads: true,
        timeout: 20000,
        // The browser does not need any CLI, okACG or catalog environment variables.
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([key, v]) =>
              v !== undefined &&
              /^(HOME|PATH|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|PROGRAMFILES(\(X86\))?|TEMP|TMP|LANG|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i.test(
                key,
              ),
          ),
        ) as Record<string, string>,
      });
    } catch {
      /* Try the next installed browser. Never attach to the user's existing browser. */
    }
  }
  throw Error(
    "无法打开专用浏览器。请确认已安装 Edge / Chrome，有桌面环境，且没有其他任务正在使用同一专用窗口。也可用 --archive 导入",
  );
}
function sameGallery(url: string, ref: Gallery) {
  try {
    return galleryLink(url)?.page === ref.page;
  } catch {
    return false;
  }
}
export function matchingArchive(url: string, ref: Gallery) {
  try {
    const u = new URL(url);
    return (
      u.origin === new URL(ref.page).origin &&
      !u.username &&
      !u.password &&
      u.pathname === "/archiver.php" &&
      u.searchParams.get("gid") === String(ref.gid) &&
      u.searchParams.get("token") === ref.token
    );
  } catch {
    return false;
  }
}
// Read only the gallery description. Never inspect login inputs or browser storage.
async function description(page: Page, ref: Gallery) {
  if (!sameGallery(page.url(), ref)) return;
  const fields = await page
    .evaluate(() => {
      const text = (selector: string) =>
        document.querySelector(selector)?.textContent?.trim() || "";
      return {
        title: text("#gn"),
        originalTitle: text("#gj"),
        category: text("#gdc"),
        pages: [...document.querySelectorAll("#gdd tr")]
          .map((el) => el.textContent?.match(/([\d,]+)\s+pages?\b/i)?.[1])
          .find(Boolean),
        tags: [...document.querySelectorAll('#taglist a[id^="ta_"]')].map(
          (el) => el.id.slice(3).replaceAll("_", " "),
        ),
      };
    })
    .catch(() => undefined);
  if (!fields?.title || !fields.pages || !sameGallery(page.url(), ref)) return;
  return galleryWork(ref, {
    ...fields,
    pages: Number(fields.pages.replaceAll(",", "")),
  });
}
async function waitForGallery(context: BrowserContext, ref: Gallery) {
  const deadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < deadline && context.pages().length) {
    for (const page of context.pages()) {
      const work = await description(page, ref);
      if (work) return { page, work };
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw Error(
    "没有读到对应画廊的题名和页数。请确认已登录并具有访问权限，返回原画廊后重试",
  );
}

// A local help tab remains accessible even if ExHentai shows no gallery
// before sign-in. Only link to the validated gallery and the official forum.
async function openGallery(
  browser: BrowserContext,
  ref: Gallery,
  keepLogin: boolean,
) {
  const guide = browser.pages()[0] ?? (await browser.newPage());
  await guide.goto("about:blank");
  await guide.setContent(`<!doctype html><html lang="zh"><meta charset="UTF-8">
 <title>okACG · 原档下载助手</title><style>
 body{max-width:600px;margin:10vh auto;padding:24px;color:#262d42;font:17px/1.8 system-ui,sans-serif}
 h1{font-size:28px}a{color:#ae3450;font-weight:600}small{color:#565e74}
 </style><main><small>okACG · ${ref.site} / ${ref.gid}</small>
 <h1>在来源站登录后，返回画廊</h1>
 <p>如果画廊空白或提示登录，先在这个窗口打开
 <a target="_blank" rel="noopener noreferrer" href="https://forums.e-hentai.org/index.php?act=Login&amp;CODE=00">官方登录页</a>，登录后再
 <a target="_blank" rel="noopener noreferrer" href="${ref.page}">打开目标画廊</a>。账号需要具备相应访问权限。</p>
 <p>只查资料时，读取完成后窗口会关闭。下载时，请在 Archive Download 里选择 Original，核对 GP 或 Credits 后自行确认。如果显示开始下载的链接，请点击一次，等工具接收完文件。</p>
 <small>${keepLogin ? "本次使用专用浏览器配置，登录状态由浏览器和原站管理。" : "本次使用临时浏览器，结束后会清理临时配置。"}</small></main></html>`);
  const gallery = await browser.newPage();
  await gallery
    .goto(ref.page, { waitUntil: "domcontentloaded", timeout: 60000 })
    .catch(() => {});
  if (ref.site === "ExHentai" && !(await description(gallery, ref)))
    await guide.bringToFront();
}

// Listen only to the matching archive window. The user chooses the option and
// approves GP/Credits there. Never click an order, membership or balance control.
export async function receiveArchive(
  context: BrowserContext,
  page: Page,
  ref: Gallery,
): Promise<Download> {
  let resolveDownload!: (value: Download) => void;
  const pending = new Promise<Download>((r) => {
    resolveDownload = r;
  });
  const seen = new Set<Page>();
  const bind = (p: Page) => {
    if (seen.has(p)) return;
    seen.add(p);
    p.on("download", (d) => {
      if (!matchingArchive(p.url(), ref) || !/^https:\/\//i.test(d.url()))
        return;
      resolveDownload(d);
    });
  };
  context.on("page", bind);
  context.pages().forEach(bind);
  console.error(
    "请登录原站，在对应画廊的 Archive Download 窗口选择 Original，并自行确认费用。若出现开始下载链接，请点击。不要选择重采样版。",
  );
  // Some layouts use an onclick-only anchor without an accessible link role.
  const link = page
    .locator("a")
    .filter({ hasText: /^\s*Archive Download\s*$/i });
  if (sameGallery(page.url(), ref) && (await link.count()) === 1)
    await link.click({ timeout: 6000 }).catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const closed = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(Error("等待原站下载超时。若已购买，请使用已有归档，勿重复扣费")),
      30 * 60 * 1000,
    );
    context.once("close", () =>
      reject(Error("浏览器已关闭，没有接收到对应归档")),
    );
  });
  try {
    return await Promise.race([pending, closed]);
  } finally {
    clearTimeout(timer);
    context.off("page", bind);
  }
}

export async function browseGallery<T>(
  ref: Gallery,
  options: GalleryOptions,
  action: (work: GalleryWork, receive: () => Promise<string>) => Promise<T>,
) {
  const profile = options.keepLogin
    ? join(homedir(), ".okacg-import", "gallery-browser")
    : await mkdtemp(join(tmpdir(), "okacg-gallery-"));
  let context: BrowserContext | undefined;
  let saved: string | undefined;
  try {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    context = await launch(profile);
    const browser = context;
    console.error(
      "请在专用浏览器中按站点要求登录，再返回请求的画廊。账号权限、下载速度与配额均由来源站决定。",
    );
    await openGallery(browser, ref, !!options.keepLogin);
    const { page, work } = await waitForGallery(browser, ref);
    const result = await action(work, async () => {
      // Save a private copy before the browser closes. If local validation fails
      // the user keeps the purchased archive and need not pay a second time.
      const d = await receiveArchive(browser, page, ref);
      const dir = resolve(options.output ?? temporaryRoot());
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const scratch = await mkdtemp(join(dir, "gallery-" + ref.gid + "-"));
      const file = join(scratch, "archive.zip");
      try {
        await d.saveAs(file);
      } catch {
        await rm(file, { force: true });
        await rm(scratch, { recursive: true, force: true });
        throw Error("官方归档下载没有完成，请在原站核对下载状态");
      }
      saved = scratch;
      return file;
    });
    if (saved) await rm(saved, { recursive: true, force: true });
    return result;
  } catch (e) {
    if (saved)
      console.error(
        "未完成整理，保留下载文件供核对",
        join(saved, "archive.zip"),
      );
    throw e;
  } finally {
    await context?.close().catch(() => {});
    if (!options.keepLogin)
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
