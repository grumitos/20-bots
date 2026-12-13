import { SIZE } from "../media.ts";
import { allowed, guardedFetch } from "./guard.ts";
import type { LinkItem, MediaKind } from "./index.ts";
import { resolveWithFallback } from "./ytdlp.ts";

export const INSTAGRAM_HOSTS = ["instagram.com"];
const MEDIA_HOSTS = ["cdninstagram.com", "fbcdn.net"];
const POST_PATH = /^\/(?:[^/]+\/)?(?:p|reels?|tv)\/([\w-]+)(?:\/|$)/;
const NO_MEDIA = "El post de Instagram no tiene fotos ni video";
const LOGIN = "El post de Instagram requiere iniciar sesión (o Instagram limitó las consultas)";
const CRAWLER = { "User-Agent": "facebookexternalhit/1.1" };

type Resource = { src: string; config_width: number };
type Node = { is_video?: boolean; video_url?: string; display_url?: string };
type Post = Node & { display_resources?: Resource[]; edge_sidecar_to_children?: { edges: { node: Node & { display_resources?: Resource[] } }[] } };

export const isInstagramPost = (url: URL) => POST_PATH.test(url.pathname);
const item = (url: string): LinkItem => ({ url, hosts: MEDIA_HOSTS });

function photo({ display_url, display_resources = [] }: Post) {
  const fits = display_resources.filter((r) => r.config_width >= SIZE);
  return fits.sort((a, b) => a.config_width - b.config_width)[0]?.src ?? display_url;
}

// Los carruseles y los videos vienen en contextJSON; una foto sola, solo en la etiqueta <img>
async function fromEmbed(code: string): Promise<LinkItem[]> {
  const url = `https://www.instagram.com/p/${code}/embed/captioned/`;
  const { data } = await guardedFetch(url, INSTAGRAM_HOSTS, { headers: CRAWLER, timeout: 15_000 });
  const html = data.toString("utf8");
  const context = html.match(/"contextJSON":("(?:[^"\\]|\\.)*")/)?.[1];
  const post: Post | undefined = context && JSON.parse(JSON.parse(context)).gql_data?.shortcode_media;
  if (post) {
    const children = post.edge_sidecar_to_children?.edges.map((e) => e.node) ?? [post];
    if (children.some((c) => c.is_video && !c.video_url)) return [];
    return children.map((n) => (n.is_video ? n.video_url : photo(n))).filter((u) => u != null).map(item);
  }
  const img = html.match(/class="EmbeddedMediaImage"[^>]*?\ssrc="([^"]+)"/)?.[1];
  return img ? [item(img.replaceAll("&amp;", "&"))] : [];
}

const fromCdn = (link: string) => {
  const url = URL.parse(link);
  return Boolean(url && allowed(url, MEDIA_HOSTS));
};

const ERRORS: [RegExp, string][] = [[/login|log in|rate-limit|not authorized|private/i, LOGIN], [/No video|not available|unavailable/i, NO_MEDIA]];

export const resolveInstagram = (link: string, kind?: MediaKind): Promise<LinkItem[]> =>
  resolveWithFallback(link, kind, {
    primary: () => fromEmbed(new URL(link).pathname.match(POST_PATH)?.[1] ?? ""),
    warn: "Sin datos del embed de Instagram",
    providerCode: "instagram",
    errors: ERRORS,
    noMedia: NO_MEDIA,
    accepts: fromCdn,
    hosts: MEDIA_HOSTS,
  });
