import { botError } from "../errors.ts";
import { log } from "../log.ts";
import { fetchJson } from "./guard.ts";
import type { LinkItem, MediaKind } from "./index.ts";
import {
  classifyYtDlp,
  pickVideos,
  transientLinkError,
  ytDlp,
  ytDlpReason,
  type Format,
} from "./ytdlp.ts";

export const TWITTER_HOSTS = ["x.com", "twitter.com"];
const EMBEDS = "cdn.syndication.twimg.com";
const POST_PATH = /^\/(?:[^/]+|i\/web)\/status\/(\d+)(?:\/|$)/;
const NO_MEDIA = "El post de Twitter/X no tiene fotos, video ni GIF";
const LOGIN = "El post de Twitter/X requiere iniciar sesión";
const PHOTOS = ["pbs.twimg.com"];
const VIDEOS = ["video.twimg.com"];
const MP4 = /^https:\/\/video\.twimg\.com\/[^?]+\.mp4(\?|$)/;

type Variant = { content_type?: string; bitrate?: number; url: string };
type MediaDetail = {
  type: string;
  media_url_https: string;
  original_info?: { width?: number; height?: number };
  video_info?: { variants?: Variant[] };
};
type Tweet = { mediaDetails?: MediaDetail[]; quoted_tweet?: { mediaDetails?: MediaDetail[] } };

export const isTwitterPost = (url: URL) => POST_PATH.test(url.pathname);

// Los MP4 del embed se tratan como formatos de yt-dlp para reusar su selector
function formatsOf(item: MediaDetail): Format[] {
  return (item.video_info?.variants ?? [])
    .filter((v) => v.content_type === "video/mp4" && MP4.test(v.url))
    .map((v) => {
      const dim = v.url.match(/\/(\d+)x(\d+)\//);
      const width = Number(dim?.[1] ?? item.original_info?.width ?? 0);
      const height = Number(dim?.[2] ?? item.original_info?.height ?? 0);
      return {
        url: v.url,
        protocol: "https",
        vcodec: "h264",
        acodec: item.type === "animated_gif" ? "none" : "aac",
        ...(width > 0 ? { width } : {}),
        ...(height > 0 ? { height } : {}),
        ...(v.bitrate ? { tbr: v.bitrate / 1000 } : {}),
      };
    });
}

// Medios del post o, sin medios propios, los del citado (fotos, GIF y videos)
async function fromSyndication(id: string, kind?: MediaKind): Promise<LinkItem[]> {
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
  const url = `https://${EMBEDS}/tweet-result?${new URLSearchParams({ id, token })}`;
  const tweet = await fetchJson<Tweet>(url, [EMBEDS], { "User-Agent": "Googlebot" });
  const media = tweet.mediaDetails?.length ? tweet.mediaDetails : tweet.quoted_tweet?.mediaDetails;
  return (media ?? []).flatMap((item): LinkItem[] => {
    if (item.type === "photo") {
      const url = new URL(item.media_url_https);
      url.searchParams.set("name", "medium");
      return [{ url: url.href, hosts: PHOTOS }];
    }
    if (item.type === "animated_gif" || item.type === "video") {
      const [video] = pickVideos({ formats: formatsOf(item) }, () => true, kind);
      return video ? [{ url: video, hosts: VIDEOS }] : [];
    }
    return [];
  });
}

function ytDlpError(err: Error, firstTransient = false) {
  const reason = ytDlpReason(err);
  const failure = classifyYtDlp(reason);
  const retry = failure === "transient" || (failure === "unknown" && firstTransient);
  const code = retry ? "link_retry" : "twitter";
  if (/No video|not available|unavailable/i.test(reason)) return botError(code, NO_MEDIA);
  if (/requires authentication|not authorized|log ?in/i.test(reason)) return botError(code, LOGIN);
  return botError(code, `yt-dlp: ${reason}`, err);
}

export async function resolveTwitter(link: string, kind?: MediaKind): Promise<LinkItem[]> {
  const id = new URL(link).pathname.match(POST_PATH)?.[1] ?? "";
  let firstTransient = false;
  const found = await fromSyndication(id, kind).catch((err) => {
    firstTransient = transientLinkError(err);
    log.warn("Sin medios del post de X", err);
  });
  if (found?.length) return found.slice(0, 10);
  const info = await ytDlp(link).catch((err) => Promise.reject(ytDlpError(err, firstTransient)));
  const urls = pickVideos(info, (url) => MP4.test(url), kind);
  if (!urls.length) throw botError(firstTransient ? "link_retry" : "twitter", NO_MEDIA);
  return urls.slice(0, 10).map((url) => ({ url, hosts: VIDEOS }));
}
