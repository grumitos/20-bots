import { botError } from "../errors.ts";
import { allowed, fetchJson, guardedFetch } from "./guard.ts";
import type { LinkItem } from "./index.ts";

export const YOUTUBE_HOSTS = ["youtube.com", "youtu.be"];
const MEDIA_HOSTS = ["ytimg.com", "ggpht.com", "googleusercontent.com"];
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const COMMENT_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/;
const NO_ATTACHMENT = "El comentario de YouTube no existe o no tiene un adjunto";

type Continuation = { token: string; request?: string };
type ImageSource = { url?: string; width?: number };
type Surface = { key?: string; imageAttachmentViewModel?: { commentImageAttachmentViewModel?: { image?: { sources?: ImageSource[] } } } };
type Mutation = { entityKey?: string; payload?: { commentSurfaceEntityPayload?: Surface } };
type Innertube = { onResponseReceivedEndpoints?: unknown[]; frameworkUpdates?: { entityBatchUpdate?: { mutations?: Mutation[] } } };

export function youtubeVideoId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (host !== "youtube.com" && host !== "youtu.be" && !host.endsWith(".youtube.com")) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const id = host === "youtu.be" ? parts[0]
    : parts[0] === "watch" ? url.searchParams.get("v")
    : parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed" ? parts[1] : "";
  return VIDEO_ID.test(id ?? "") ? id! : null;
}

export const isYoutubeComment = (url: URL) =>
  Boolean(youtubeVideoId(url) && COMMENT_ID.test(url.searchParams.get("lc") ?? ""));

function walk(node: unknown, visit: (obj: Record<string, unknown>) => boolean | void): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((item) => walk(item, visit));
  const obj = node as Record<string, unknown>;
  return visit(obj) === true || Object.values(obj).some((value) => walk(value, visit));
}

function collectContinuations(node: unknown): Continuation[] {
  const out: Continuation[] = [];
  const seen = new Set<string>();
  walk(node, (obj) => {
    const cmd = (obj.continuationItemRenderer as { continuationEndpoint?: { continuationCommand?: Continuation } } | undefined)
      ?.continuationEndpoint?.continuationCommand;
    if (cmd?.token && !seen.has(cmd.token)) { seen.add(cmd.token); out.push(cmd); }
  });
  return out;
}

function commentContinuations(initialData: Record<string, unknown>): Continuation[] {
  const sections: unknown[] = [];
  const panels = Array.isArray(initialData.engagementPanels) ? initialData.engagementPanels : [];
  for (const panel of panels) {
    const r = (panel as { engagementPanelSectionListRenderer?: Record<string, unknown> })?.engagementPanelSectionListRenderer;
    if (r?.targetId === "engagement-panel-comments-section" || r?.panelIdentifier === "comment-item-section") {
      sections.push(r.content);
    }
  }
  const results = (initialData.contents as { twoColumnWatchNextResults?: { results?: { results?: { contents?: unknown[] } } } } | undefined)
    ?.twoColumnWatchNextResults?.results?.results?.contents;
  for (const item of results ?? []) {
    const section = (item as { itemSectionRenderer?: Record<string, unknown> })?.itemSectionRenderer;
    if (section?.sectionIdentifier === "comment-item-section") sections.push(section);
  }
  return collectContinuations(sections);
}

function findSurfaceKey(node: unknown, commentId: string): string | null {
  let found: string | null = null;
  walk(node, (obj) => {
    if (obj.commentId === commentId && typeof obj.commentSurfaceKey === "string") {
      found = obj.commentSurfaceKey;
      return true;
    }
  });
  return found;
}

function replyContinuations(node: unknown, parentId: string): Continuation[] {
  const replies: unknown[] = [];
  walk(node, (obj) => {
    const thread = obj.commentThreadRenderer as { commentViewModel?: unknown; replies?: unknown } | undefined;
    if (thread?.replies && findSurfaceKey(thread.commentViewModel, parentId)) {
      replies.push(thread.replies);
      return true;
    }
  });
  return collectContinuations(replies).slice(0, 2);
}

function attachmentUrl(response: Innertube, surfaceKey: string): string | null {
  const mutations = response.frameworkUpdates?.entityBatchUpdate?.mutations ?? [];
  const surface = mutations.find((m) => m.entityKey === surfaceKey || m.payload?.commentSurfaceEntityPayload?.key === surfaceKey)
    ?.payload?.commentSurfaceEntityPayload;
  const sources = surface?.imageAttachmentViewModel?.commentImageAttachmentViewModel?.image?.sources ?? [];
  const best = sources
    .filter((s): s is ImageSource & { url: string } => typeof s.url === "string" && Boolean(s.url))
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
  const parsed = best && URL.parse(best.url);
  return parsed && allowed(parsed, MEDIA_HOSTS) ? parsed.href : null;
}

function pickAttachment(response: Innertube, commentId: string): LinkItem[] | null {
  const surfaceKey = findSurfaceKey(response.onResponseReceivedEndpoints, commentId);
  if (!surfaceKey) return null;
  const url = attachmentUrl(response, surfaceKey);
  if (!url) throw botError("youtube", NO_ATTACHMENT);
  return [{ url, hosts: MEDIA_HOSTS }];
}

function fetchContinuation(apiKey: string, clientVersion: string, cmd: Continuation) {
  const endpoint = cmd.request === "CONTINUATION_REQUEST_TYPE_BROWSE" ? "browse" : "next";
  const url = `https://www.youtube.com/youtubei/v1/${endpoint}?key=${encodeURIComponent(apiKey)}`;
  const body = JSON.stringify({ context: { client: { clientName: "WEB", clientVersion } }, continuation: cmd.token });
  return fetchJson<Innertube>(url, YOUTUBE_HOSTS, { "Content-Type": "application/json", "Accept-Language": "en-US,en;q=0.9" }, { method: "POST", timeout: 15_000, body });
}

export async function resolveYoutubeComment(link: string): Promise<LinkItem[]> {
  const parsed = new URL(link);
  const videoId = youtubeVideoId(parsed);
  const commentId = parsed.searchParams.get("lc") ?? "";
  if (!videoId || !COMMENT_ID.test(commentId)) throw botError("youtube", NO_ATTACHMENT);

  const kind = parsed.pathname.startsWith("/shorts/") ? `shorts/${videoId}?` : `watch?v=${videoId}&`;
  const { data } = await guardedFetch(`https://www.youtube.com/${kind}lc=${encodeURIComponent(commentId)}`, YOUTUBE_HOSTS, {
    timeout: 15_000,
    headers: { "Accept-Language": "en-US,en;q=0.9" },
  });
  const html = data.toString("utf8");
  const initialMatch =
    html.match(/var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/) ??
    html.match(/window\["ytInitialData"\]\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
  const apiKey = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
  const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] ?? "2.20261206.00.00";
  if (!initialMatch?.[1] || !apiKey) throw botError("youtube", "YouTube no devolvió los datos del comentario");

  const initialData = JSON.parse(initialMatch[1]) as Record<string, unknown>;
  for (const cmd of commentContinuations(initialData)) {
    const response = await fetchContinuation(apiKey, clientVersion, cmd);
    const hit = pickAttachment(response, commentId);
    if (hit) return hit;
    if (!commentId.includes(".")) continue;
    const parentId = commentId.split(".")[0]!;
    for (const replyCmd of replyContinuations(response.onResponseReceivedEndpoints, parentId)) {
      const replyHit = pickAttachment(await fetchContinuation(apiKey, clientVersion, replyCmd), commentId);
      if (replyHit) return replyHit;
    }
  }
  throw botError("youtube", NO_ATTACHMENT);
}
