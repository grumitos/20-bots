import { readBody } from "./links/guard.ts";
import type { Media } from "./media.ts";

const AVATAR_BYTES = 4 * 1024 * 1024;

export type TextPage = {
  setViewport(viewport: { width: number; height: number }): Promise<unknown>;
  setContent(html: string, options?: { waitUntil?: "load" }): Promise<unknown>;
  evaluate<T>(pageFunction: () => T): Promise<T>;
  evaluate<T, A>(pageFunction: (arg: A) => T, arg: A): Promise<T>;
  screenshot(options: { type: "png"; omitBackground: boolean }): Promise<Uint8Array>;
  close(): Promise<unknown>;
};

export type TextBrowser = { newPage(): Promise<TextPage> };

export type TextCard = {
  html: string;
  format: (text: string) => string;
  maxChars: number;
  maxContent: number;
  size: number;
  margin: number;
};

const isImageData = (type: string) => /^image\/(?:png|jpe?g|webp|gif|avif)$/.test(type);

// La foto se lee con tope: un avatar enorme no debe cargar la página del sticker
export async function imageDataUri(url: string | null, maxBytes = AVATAR_BYTES) {
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!res.ok || !isImageData(type)) {
      await res.body?.cancel();
      return null;
    }
    const { data } = await readBody(res, {
      maxBytes,
      tooBig: () => new Error("Avatar demasiado grande"),
      empty: () => new Error("Avatar vacío"),
    });
    return `data:${type};base64,${data.toString("base64")}`;
  } catch {
    return null;
  }
}

export async function renderText(
  browser: TextBrowser,
  card: TextCard,
  source: string,
): Promise<Media> {
  const chars = Array.from(new Intl.Segmenter().segment(source.trim()), (part) => part.segment);
  const cut = (count: number) =>
    count < chars.length ? `${chars.slice(0, count).join("").trimEnd()}…` : chars.join("");
  const tab = await browser.newPage();
  try {
    await tab.setViewport({ width: card.size, height: card.size });
    await tab.setContent(card.html, { waitUntil: "load" });
    await tab.evaluate(() => document.fonts.ready);
    const place = (count: number) =>
      tab.evaluate(
        ({ content, maxContent }) => {
          document.querySelector(".text")!.innerHTML = content;
          return document.getElementById("wrap")!.offsetHeight <= maxContent;
        },
        { content: card.format(cut(count)), maxContent: card.maxContent },
      );
    let low = 0;
    let high = Math.min(chars.length, card.maxChars);
    if (await place(high)) low = high;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (await place(mid)) low = mid;
      else high = mid - 1;
    }
    await place(low);
    await tab.evaluate((size) => {
      const wrap = document.getElementById("wrap")!;
      wrap.style.transform = `scale(${Math.min(size / wrap.offsetWidth, size / wrap.offsetHeight)})`;
    }, card.size - 2 * card.margin);
    const png = await tab.screenshot({ type: "png", omitBackground: true });
    return { data: Buffer.from(png), mimetype: "image/png" };
  } finally {
    await tab.close().catch(() => undefined);
  }
}
