import { botError } from "../errors.ts";
import { allowed, guardedFetch, readBody, USER_AGENT } from "./guard.ts";
import type { LinkItem } from "./index.ts";

export const YOUTUBE_HOSTS = ["youtube.com", "youtu.be"];
const MEDIA_HOSTS = ["ytimg.com", "ggpht.com", "googleusercontent.com"];
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const COMMENT_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/;
const NO_ATTACHMENT = "El comentario de YouTube no existe o no tiene un adjunto";
const API_BYTES = 10 * 1024 * 1024;

type Continuation = { token: string; request?: string };
type ImageSource = { url?: string; width?: number; height?: number };
type SurfacePayload = {
  key?: string;
  imageAttachmentViewModel?: {
    commentImageAttachmentViewModel?: {
      image?: { sources?: ImageSource[] };
    };
  };
};
type Mutation = {
  entityKey?: string;
  payload?: { commentSurfaceEntityPayload?: SurfacePayload };
};
type InnertubeResponse = {
  onResponseReceivedEndpoints?: unknown[];
  frameworkUpdates?: { entityBatchUpdate?: { mutations?: Mutation[] } };
};

export function youtubeVideoId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (host !== "youtube.com" && host !== "youtu.be" && !host.endsWith(".youtube.com")) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  let id = "";
  if (host === "youtu.be") id = parts[0] ?? "";
  else if (parts[0] === "watch") id = url.searchParams.get("v") ?? "";
  else if (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") id = parts[1] ?? "";
  return VIDEO_ID.test(id) ? id : null;
}

export const isYoutubeComment = (url: URL) =>
  Boolean(youtubeVideoId(url) && COMMENT_ID.test(url.searchParams.get("lc") ?? ""));

function collectContinuations(node: unknown, out: Continuation[] = []): Continuation[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectContinuations(item, out);
    return out;
  }
  const obj = node as Record<string, unknown>;
  const cmd = (
    obj.continuationItemRenderer as
      | { continuationEndpoint?: { continuationCommand?: Continuation } }
      | undefined
  )?.continuationEndpoint?.continuationCommand;
  if (cmd?.token) out.push(cmd);
  for (const value of Object.values(obj)) collectContinuations(value, out);
  return out;
}

function commentContinuations(initialData: Record<string, unknown>): Continuation[] {
  const sections: unknown[] = [];
  const panels = Array.isArray(initialData.engagementPanels) ? initialData.engagementPanels : [];
  for (const panel of panels) {
    const renderer = (panel as { engagementPanelSectionListRenderer?: Record<string, unknown> })
      ?.engagementPanelSectionListRenderer;
    if (
      renderer?.targetId === "engagement-panel-comments-section" ||
      renderer?.panelIdentifier === "comment-item-section"
    ) {
      sections.push(renderer.content);
    }
  }
  const results = (
    initialData.contents as {
      twoColumnWatchNextResults?: { results?: { results?: { contents?: unknown[] } } };
    } | undefined
  )?.twoColumnWatchNextResults?.results?.results?.contents;
  for (const item of results ?? []) {
    const section = (item as { itemSectionRenderer?: Record<string, unknown> })?.itemSectionRenderer;
    if (section?.sectionIdentifier === "comment-item-section") sections.push(section);
  }
  const found = sections.flatMap((section) => collectContinuations(section));
  const seen = new Set<string>();
  return found.filter((cmd) => !seen.has(cmd.token) && Boolean(seen.add(cmd.token)));
}

function findSurfaceKey(node: unknown, commentId: string): string | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findSurfaceKey(item, commentId);
      if (found) return found;
    }
    return null;
  }
  const obj = node as Record<string, unknown>;
  if (obj.commentId === commentId && typeof obj.commentSurfaceKey === "string") {
    return obj.commentSurfaceKey;
  }
  for (const value of Object.values(obj)) {
    const found = findSurfaceKey(value, commentId);
    if (found) return found;
  }
  return null;
}

function replyContinuations(node: unknown, out: Continuation[] = []): Continuation[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) replyContinuations(item, out);
    return out;
  }
  const obj = node as Record<string, unknown>;
  if (obj.commentRepliesRenderer) collectContinuations(obj.commentRepliesRenderer, out);
  for (const value of Object.values(obj)) replyContinuations(value, out);
  return out;
}

function attachmentUrl(response: InnertubeResponse, surfaceKey: string): string | null {
  const mutations = response.frameworkUpdates?.entityBatchUpdate?.mutations ?? [];
  const surface = mutations.find(
    (m) => m.entityKey === surfaceKey || m.payload?.commentSurfaceEntityPayload?.key === surfaceKey,
  )?.payload?.commentSurfaceEntityPayload;
  const sources =
    surface?.imageAttachmentViewModel?.commentImageAttachmentViewModel?.image?.sources ?? [];
  const best = [...sources]
    .filter((s): s is ImageSource & { url: string } => typeof s.url === "string" && Boolean(s.url))
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
  if (!best) return null;
  const parsed = URL.parse(best.url);
  return parsed && allowed(parsed, MEDIA_HOSTS) ? parsed.href : null;
}

async function fetchContinuation(
  apiKey: string,
  clientVersion: string,
  cmd: Continuation,
): Promise<InnertubeResponse> {
  const endpoint = cmd.request === "CONTINUATION_REQUEST_TYPE_BROWSE" ? "browse" : "next";
  const url = `https://www.youtube.com/youtubei/v1/${endpoint}?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      "Accept-Language": "en-US,en;q=0.9",
    },
    body: JSON.stringify({
      context: { client: { clientName: "WEB", clientVersion } },
      continuation: cmd.token,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw botError("link_http", `www.youtube.com respondió HTTP ${res.status}`);
  }
  const { data } = await readBody(res, {
    maxBytes: API_BYTES,
    tooBig: () => botError("link_size", "La respuesta de YouTube supera 10 MB"),
    empty: () => botError("link_empty", "www.youtube.com no devolvió cuerpo"),
  });
  return JSON.parse(data.toString("utf8")) as InnertubeResponse;
}

export async function resolveYoutubeComment(link: string): Promise<LinkItem[]> {
  const parsed = new URL(link);
  const videoId = youtubeVideoId(parsed);
  const commentId = parsed.searchParams.get("lc") ?? "";
  if (!videoId || !COMMENT_ID.test(commentId)) throw botError("youtube", NO_ATTACHMENT);

  const pageUrl = parsed.pathname.startsWith("/shorts/")
    ? `https://www.youtube.com/shorts/${videoId}?lc=${encodeURIComponent(commentId)}`
    : `https://www.youtube.com/watch?v=${videoId}&lc=${encodeURIComponent(commentId)}`;
  const { data } = await guardedFetch(pageUrl, YOUTUBE_HOSTS, {
    timeout: 15_000,
    headers: { "Accept-Language": "en-US,en;q=0.9" },
  });
  const html = data.toString("utf8");
  const initialMatch =
    html.match(/var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/) ??
    html.match(/window\["ytInitialData"\]\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
  const apiKey = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
  const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] ?? "2.20261206.00.00";
  if (!initialMatch?.[1] || !apiKey) {
    throw botError("youtube", "YouTube no devolvió los datos del comentario");
  }

  const initialData = JSON.parse(initialMatch[1]) as Record<string, unknown>;
  const continuations = commentContinuations(initialData);
  for (const cmd of continuations) {
    const response = await fetchContinuation(apiKey, clientVersion, cmd);
    const surfaceKey = findSurfaceKey(response.onResponseReceivedEndpoints, commentId);
    if (surfaceKey) {
      const url = attachmentUrl(response, surfaceKey);
      if (url) return [{ url, hosts: MEDIA_HOSTS }];
      throw botError("youtube", NO_ATTACHMENT);
    }
    if (commentId.includes(".")) {
      for (const replyCmd of replyContinuations(response.onResponseReceivedEndpoints)) {
        const replyRes = await fetchContinuation(apiKey, clientVersion, replyCmd);
        const replyKey = findSurfaceKey(replyRes.onResponseReceivedEndpoints, commentId);
        if (replyKey) {
          const url = attachmentUrl(replyRes, replyKey);
          if (url) return [{ url, hosts: MEDIA_HOSTS }];
          throw botError("youtube", NO_ATTACHMENT);
        }
      }
    }
  }
  throw botError("youtube", NO_ATTACHMENT);
}
