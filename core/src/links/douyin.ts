import { botError } from "../errors.ts";
import { guardedFetch } from "./guard.ts";
import type { LinkItem } from "./index.ts";

export const DOUYIN_HOSTS = ["douyin.com", "iesdouyin.com"];
const MEDIA_HOSTS = [
  ...DOUYIN_HOSTS,
  "snssdk.com",
  "douyinvod.com",
  "zjcdn.com",
  "douyinpic.com",
  "douyincdn.com",
  "douyinstatic.com",
  "byteimg.com",
  "bytedance.com",
  "bytevcloudapi.com",
  "ibytedtos.com",
  "amemv.com",
  "pstatp.com",
  "ixigua.com",
  "toutiaovod.com",
];
// La página móvil de iesdouyin entrega window._ROUTER_DATA con los medios sin pedir sesión.
const MOBILE = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
    "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
};
const SHORT_PATH = /^\/[A-Za-z0-9_-]+\/?$/;
const POST_PATH = /^\/(?:share\/)?(video|note|slides)\/(\d+)(?:\/|$)/i;

type UrlList = { url_list?: string[] };
type Aweme = {
  video?: { play_addr?: UrlList; bit_rate?: { play_addr?: UrlList }[] };
  images?: UrlList[] | null;
  music?: { play_url?: UrlList };
};
type RouterData = { loaderData?: Record<string, { videoInfoRes?: { item_list?: Aweme[] } }> };

const isShort = (url: URL) => url.hostname.toLowerCase() === "v.douyin.com" && SHORT_PATH.test(url.pathname);

function extractPost(url: URL): { kind: "video" | "note"; id: string } | null {
  const match = url.pathname.match(POST_PATH);
  if (match) return { kind: match[1]!.toLowerCase() === "video" ? "video" : "note", id: match[2]! };
  const modal = url.searchParams.get("modal_id") ?? "";
  return /^\d+$/.test(modal) ? { kind: "video", id: modal } : null;
}

export const isDouyinLink = (url: URL) => isShort(url) || Boolean(extractPost(url));

const httpsOf = (raw?: string) => (raw ? raw.replace(/^http:\/\//i, "https://") : undefined);
const pickImage = (urls: string[]) => httpsOf(urls.find((u) => /\.jpe?g(\?|$)/i.test(u)) ?? urls[0]);

export async function resolveDouyin(link: string): Promise<LinkItem[]> {
  let target = new URL(link);
  if (isShort(target)) {
    ({ url: target } = await guardedFetch(target, DOUYIN_HOSTS, {
      headers: MOBILE,
      timeout: 15_000,
      stop: (u) => !isShort(u),
    }));
  }
  const post = extractPost(target);
  if (!post) throw botError("douyin", "El enlace de Douyin no corresponde a un post");

  const shareUrl = `https://www.iesdouyin.com/share/${post.kind}/${post.id}/`;
  const { data } = await guardedFetch(shareUrl, DOUYIN_HOSTS, { headers: MOBILE, timeout: 15_000 });
  const rawJson = data.toString("utf8").match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)?.[1];
  if (!rawJson) throw botError("douyin", "Douyin no devolvió los datos del post");

  const router = JSON.parse(rawJson) as RouterData;
  const page = Object.values(router.loaderData ?? {}).find((entry) => entry?.videoInfoRes);
  const item = page?.videoInfoRes?.item_list?.[0];
  if (!item) throw botError("douyin", "El post de Douyin no existe o no está disponible");

  const photos = (item.images ?? []).map((img) => pickImage(img.url_list ?? [])).filter((u): u is string => Boolean(u));
  if (photos.length) {
    const music = httpsOf(item.music?.play_url?.url_list?.[0]);
    const audio = music ? { url: music, hosts: MEDIA_HOSTS, headers: MOBILE } : undefined;
    return photos.slice(0, 10).map((url) => ({ url, hosts: MEDIA_HOSTS, headers: MOBILE, audio }));
  }

  const rawVideo = item.video?.play_addr?.url_list?.[0] ?? item.video?.bit_rate?.[0]?.play_addr?.url_list?.[0];
  const videoUrl = httpsOf(rawVideo)?.replace("/playwm/", "/play/");
  if (!videoUrl) throw botError("douyin", "El post de Douyin no tiene video ni fotos");
  return [{ url: videoUrl, hosts: MEDIA_HOSTS, headers: MOBILE }];
}
