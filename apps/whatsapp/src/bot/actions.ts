import { readdir, readFile } from "fs/promises";
import { isAbsolute, join, relative, resolve } from "path";
import type { Message } from "whatsapp-web.js";
import pkg from "../../package.json" with { type: "json" };
import { loadImage, talk, withNames } from "../ai/followup.ts";
import texts from "@bots/core/ai/prompts.json" with { type: "json" };
import { today } from "../ai/store.ts";
import { DATA_DIR, ROOT, config } from "../config.ts";
import { botError, errorDetail } from "@bots/core/errors";
import { log } from "../log.ts";
import { findLink, linkMedia, type Link, type LinkItem, type MediaKind } from "@bots/core/links";
import { isPermanentHttp } from "@bots/core/links/ytdlp";
import {
  MAX_AUDIO_SECONDS as MAX_MEDIA_AUDIO_SECONDS,
  MAX_CLIP_SECONDS,
  MAX_MEDIA_BYTES,
  convertMedia,
  findMediaLink,
  parseRange,
  rangeLength,
} from "@bots/core/clip";
import { bubble } from "../sticker/bubble.ts";
import { MAX_SECONDS, toSticker, toStickerAudio, type AudioTrack } from "../sticker/tools.ts";
import { client, connectionState } from "../wa/client.ts";
import { chatOf, isGroup, messageId, messageKey, rawOf, selfId, widOf } from "../wa/identity.ts";
import type { Raw, Sender } from "../wa/identity.ts";
import { download, downloadAudio, hasAttachment, hasAudio, hasMedia, imageType, isVideo, messageText } from "../wa/media.ts";
import type { Media } from "@bots/core/media";
import { createMediaReplyPool, readPoolAsset } from "@bots/core/media-replies";
import type { Focus, Ratio } from "@bots/core/webp";
import { enqueue, quotedId, react, send, type SendOptions } from "../wa/send.ts";
import { isOwner } from "./access.ts";
import type { Command } from "./commands.ts";
import {
  MAX_CATCHUP_MS,
  PENDING_TTL_MS,
  getAlbum,
  isDone,
  markDone,
  readAlbumRef,
  writeAlbumRef,
  type Album,
} from "./handle.ts";
import { limitNotice, refund, take, type Use } from "./quota.ts";
import type { Route } from "./route.ts";

type Base = { msg: Message; raw: Raw; chatId: string; sender: Sender; route: Route };
type Extra = {
  quote?: string;
  notified?: boolean;
  noRefund?: boolean;
  retry?: boolean;
  album?: Album;
  audioLoad?: AudioTrack | (() => Promise<Media>);
};
export type Request = Base & Extra;
type Options = SendOptions;
type Make = (last: boolean) => Promise<string | Media | null>;
type Sent = (id: string | null) => void;
type Delivery = { kind: "sent"; id: string } | { kind: "skipped" | "uncertain" };
type Visual = { key?: string; load: () => Promise<Media>; ref?: string };
type PendingSource =
  | { need: "audio"; visuals: Visual[] }
  | { need: "visual"; audio: AudioTrack };
type PendingAudio = PendingSource & {
  at: number;
  ratio?: Ratio;
  focus?: Focus;
  promptId: string;
  replyKey?: string;
  album?: { id: string; key: string; audio?: string };
};

const ASSETS = join(ROOT, "assets");
const FLOW_REACTION = "😂";
const ERROR_REACTION = "🥲";
const WAITING_AUDIO = "Esperando audio. Responde a este mensaje con un audio o una nota de voz.";
const WAITING_VISUAL = "Esperando imagen o video. Responde a este mensaje con el archivo o enlace.";
const CLIP_LIMIT = `Máximo ${MAX_CLIP_SECONDS} s.`;
const AUDIO_LIMIT = `Máximo ${MAX_MEDIA_AUDIO_SECONDS / 60} min.`;
const STICKER: Options = { sendMediaAsSticker: true };
const pendingAudio = new Map<string, PendingAudio>();
const PERMANENT_ERRORS = new Set([
  "media_expired",
  "media_download",
  "clip_no_video",
  "clip_no_audio",
  "clip_range",
  "clip_long",
  "clip_large",
  "clip_live",
  "clip_permanent",
  "sticker_size",
  "audio_sticker_unsupported",
  "link_host",
  "link_redirects",
  "link_size",
  "twitter",
  "tiktok",
  "instagram",
  "youtube",
  "ai_401",
  "ai_403",
  "ai_404",
]);

function isPermanentError(err: unknown) {
  const e = err as { code?: string; message?: string };
  if (e?.code && PERMANENT_ERRORS.has(e.code)) return true;
  if (e?.code === "link_http" || e?.code === "media_http") {
    const code = Number(e.message?.match(/HTTP (\d+)/)?.[1] ?? 0);
    return isPermanentHttp(code);
  }
  return false;
}

const pendingKey = (chatId: string, sender: Sender) => `${chatId}:${sender.key}`;

function peekPending(chatId: string, sender: Sender) {
  const now = Date.now();
  for (const [key, entry] of pendingAudio) {
    if (now - entry.at > (entry.replyKey ? MAX_CATCHUP_MS : PENDING_TTL_MS)) pendingAudio.delete(key);
  }
  return pendingAudio.get(pendingKey(chatId, sender));
}

function clearPending(req: Request) {
  pendingAudio.delete(pendingKey(req.chatId, req.sender));
}

// Única ficha serializable del álbum que espera audio: hijos por id, sin medios.
function persistAlbum(chatId: string, senderKey: string, entry: PendingAudio & { need: "audio" }) {
  if (!entry.album) return;
  const children = entry.visuals.flatMap(({ key, ref }) => (key && ref ? [{ id: ref, key }] : []));
  writeAlbumRef(`${chatId}:${senderKey}`, {
    album: entry.album.id,
    key: entry.album.key,
    children,
    prompt: entry.promptId,
    at: entry.at,
    ...(entry.ratio ? { ratio: entry.ratio } : {}),
    ...(entry.focus ? { focus: entry.focus } : {}),
    ...(entry.replyKey ? { reply: entry.replyKey } : {}),
    ...(entry.album.audio ? { audio: entry.album.audio } : {}),
  });
}

async function rawById(id: string) {
  const msg = await client.getMessageById(id);
  if (!msg) throw new Error("Medio no descargable");
  return rawOf(msg);
}

async function albumChild(id: string) {
  return download(await rawById(id));
}

function albumPending(chatId: string, sender: Sender, albumId?: string) {
  const key = pendingKey(chatId, sender);
  const entry = peekPending(chatId, sender);
  if (entry) {
    return !albumId || (entry.need === "audio" && entry.album?.id === albumId) ? entry : undefined;
  }
  const ref = readAlbumRef(key);
  if (!ref || (albumId && ref.album !== albumId)) return undefined;
  if (Date.now() - ref.at > (ref.reply ? MAX_CATCHUP_MS : PENDING_TTL_MS)) {
    writeAlbumRef(key, null);
    return undefined;
  }
  const restored: PendingAudio & { need: "audio" } = {
    need: "audio",
    visuals: ref.children.map(({ id, key }) => ({ key, ref: id, load: () => albumChild(id) })),
    at: ref.at,
    ratio: ref.ratio,
    focus: ref.focus,
    promptId: ref.prompt,
    replyKey: ref.reply,
    album: { id: ref.album, key: ref.key, audio: ref.audio },
  };
  pendingAudio.set(key, restored);
  return restored;
}

function mergeAlbumVisuals(
  chatId: string,
  senderKey: string,
  entry: PendingAudio & { need: "audio" },
  visuals: Visual[],
) {
  let changed = false;
  for (const visual of visuals) {
    if (visual.key && entry.visuals.some(({ key }) => key === visual.key)) continue;
    entry.visuals.push(visual);
    changed = true;
  }
  if (changed && entry.promptId) persistAlbum(chatId, senderKey, entry);
}

export async function requestOf(msg: Message, raw: Raw, sender: Sender, route: Route): Promise<Request> {
  const quote = raw.quotedStanzaID && route.command.kind !== "conversation" ? await quotedId(raw) : undefined;
  return { msg, raw, chatId: chatOf(raw), sender, route, quote };
}

async function quotedInput(req: Request) {
  const known = req.raw.quotedMsg;
  const wantsAudio = req.route.audio || req.route.command.kind === "audio";
  const missingSound = wantsAudio && known?.type === "sticker" && !hasAudio(known);
  if ((!missingSound && hasAttachment(known)) || known?.type === "album" || (known?.type === "chat" && known.body)) return known;
  if (!req.quote || req.quote === messageId(req.raw.id)) return known;
  const resolved = await client.getMessageById(req.quote).catch((err) => {
    log.warn("No se pudo recuperar el mensaje citado", err);
    return null;
  });
  const cited = resolved && rawOf(resolved);
  return cited && chatOf(cited) === req.chatId ? cited : known;
}

export function failedDelivery(req: Request, err: unknown, context: string): Delivery {
  log.error(context, err);
  if ((err as { code?: string } | null)?.code === "wa_send_uncertain") return { kind: "uncertain" };
  if (!isPermanentError(err)) req.retry = true;
  return { kind: "skipped" };
}

async function deliver(req: Request, content: string | Media, options: Options): Promise<Delivery> {
  try {
    return { kind: "sent", id: await send(req.chatId, content, options) };
  } catch (err) {
    return failedDelivery(req, err, "Could not send a response");
  }
}

export function reply(req: Request, use: Use, prepare: Make, options: Options = {}, sent?: Sent): Promise<Delivery> {
  const taken = take(use, req.chatId, req.sender);
  if ("resetAt" in taken) {
    if (use === "conversation") return Promise.resolve({ kind: "skipped" });
    return noticeOnce(req, limitNotice(taken));
  }
  const prepared = Promise.resolve().then(() => prepare(taken.last)).then(
    (payload) => ({ payload }),
    (err) => failedDelivery(req, err, "Could not prepare a response"),
  );
  return enqueue(req.chatId, async () => {
    const ready = await prepared;
    let result: Delivery = "kind" in ready ? ready : { kind: "skipped" };
    if ("payload" in ready && ready.payload != null) {
      result = await deliver(req, ready.payload, {
        ...options,
        quotedMessageId: req.quote ?? messageId(req.raw.id),
      });
    }
    if (result.kind === "sent" || result.kind === "uncertain") {
      try {
        sent?.(result.kind === "sent" ? result.id : null);
      } catch (err) {
        console.error("Could not record response progress", errorDetail(err));
      }
    } else if (!req.noRefund) refund(taken);
    return result;
  });
}

const hint = (req: Request, text: string, quotedMessageId = messageId(req.raw.id)) =>
  enqueue(req.chatId, () => deliver(req, text, { quotedMessageId }));

async function noticeOnce(req: Request, text: string): Promise<Delivery> {
  if (req.notified) return { kind: "skipped" };
  req.notified = true;
  return hint(req, text);
}

async function reactOnce(req: Request, emoji = FLOW_REACTION): Promise<Delivery> {
  if (req.notified) return { kind: "skipped" };
  req.notified = true;
  const id = messageId(req.raw.id);
  return enqueue(req.chatId, async () => {
    try {
      await react(id, emoji);
      return { kind: "sent", id };
    } catch (err) {
      return failedDelivery(req, err, "Could not react to a message");
    }
  });
}

async function waitForStickerSource(req: Request, source: PendingSource, ratio = req.route.ratio) {
  const text = source.need === "audio" ? WAITING_AUDIO : WAITING_VISUAL;
  const direct = req.album || hasMedia(req.raw) || hasAudio(req.raw) || findLink(messageText(req.raw));
  const key = pendingKey(req.chatId, req.sender);
  const album = req.album;
  if (album) album.key ??= messageKey(req.raw.id);
  if (album && source.need === "audio") {
    const found = albumPending(req.chatId, req.sender, album.id);
    const entry: PendingAudio & { need: "audio" } =
      found?.need === "audio"
        ? found
        : {
            ...source,
            visuals: [...source.visuals],
            at: Date.now(),
            ratio,
            focus: req.route.focus,
            promptId: "",
            album: { id: album.id, key: album.key! },
          };
    if (found?.need === "audio") mergeAlbumVisuals(req.chatId, req.sender.key, entry, source.visuals);
    else pendingAudio.set(key, entry);
    if (entry.promptId) return;
    album.request = req;
    const prompt = await hint(req, text, direct ? undefined : req.quote);
    if (prompt.kind === "sent") {
      entry.promptId = prompt.id;
      persistAlbum(req.chatId, req.sender.key, entry);
    } else if (prompt.kind === "uncertain" && pendingAudio.get(key) === entry) {
      pendingAudio.delete(key);
    }
    return;
  }
  const prompt = await hint(req, text, direct ? undefined : req.quote);
  if (prompt.kind === "sent") {
    pendingAudio.set(key, { ...source, at: Date.now(), ratio, focus: req.route.focus, promptId: prompt.id });
  }
}

const itemKeyOf = (req: Request, v: Visual, i: number) =>
  v.key ?? `${messageKey(req.raw.id)}#${i}`;

const sticker = async (req: Request, load: () => Promise<Media>, key?: string, audio?: AudioTrack, ratio = req.route.ratio) => {
  if (key && isDone(key)) return;
  let exceedsLimits = false;
  const result = await reply(
    req,
    "replies",
    async () => toSticker(await load(), ratio, req.route.focus).catch((err) => {
      exceedsLimits = err?.code === "sticker_size";
      throw err;
    }),
    audio ? { ...STICKER, stickerAudio: audio } : STICKER,
    () => key && markDone(key),
  );
  if (exceedsLimits) await noticeOnce(req, "No pude generar el sticker dentro de los límites de WhatsApp.");
  return result;
};

const ASSET_EXT = {
  stickers: /\.webp$/i,
  celebration: /\.webp$/i,
  audios: /\.(?:ogg|opus|mp3|m4a|aac|wav)$/i,
} as const;

function assetPath(section: keyof typeof ASSET_EXT, name: string) {
  if (!ASSET_EXT[section].test(name)) throw botError("media_download", `Asset no válido: ${section}/${name}`);
  const root = resolve(ASSETS, section);
  const target = resolve(root, name);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw botError("media_download", `Ruta de asset no válida: ${section}/${name}`);
  }
  return target;
}

const file = async (path: string, mimetype: string) => ({ data: await readFile(path), mimetype });

// Una nota de voz: WhatsApp espera Ogg con Opus y este tipo exacto
const voiceNote = (name: string) => file(assetPath("audios", name), "audio/ogg; codecs=opus");
const runMediaReply = createMediaReplyPool(DATA_DIR);

function mediaReply(req: Request, name: string) {
  const pool = config.mediaReplies.get(name);
  if (!pool) return;
  return runMediaReply(name, pool, async (kind, file) => {
    let delivered = false;
    await reply(req, "replies", () => readPoolAsset(ROOT, kind, file, MAX_MEDIA_BYTES),
      { sendAudioAsVoice: kind === "audio" && pool.audioAsVoice }, (id) => { delivered = id !== null; });
    return delivered;
  });
}
const authorOf = (req: Request) => (req.raw.id.fromMe ? selfId() : req.sender.id);

export const albumItemKey = (req: Request, item: Raw) =>
  `${req.album?.key ?? messageKey(req.raw.id)}#${messageKey(item.id)}`;

// Cola propia del álbum: una clave distinta del destinatario real evita mezclarse con los envíos.
const serializeAlbum = (album: Album, chatId: string, task: () => Promise<unknown>) =>
  enqueue(`album:${chatId}:${album.id}`, task);

function albumVisuals(
  req: Request,
  items: Raw[],
  prefix = req.album?.key ?? messageKey(req.raw.id),
): Visual[] {
  return items.map((item) => ({
    key: `${prefix}#${messageKey(item.id)}`,
    ref: messageId(item.id),
    load: () => download(item),
  }));
}

async function sendVisuals(req: Request, visuals: Visual[]) {
  for (const visual of visuals) await sticker(req, visual.load, visual.key);
}

// Las fotos que siguen llegando se suman al mismo pendiente y a su ficha.
export function adoptAlbumItem(
  album: Album,
  msg: Message,
  raw: Raw,
  sender: Sender,
  chatId: string,
) {
  const entry = albumPending(chatId, sender, album.id);
  if (entry?.need !== "audio" || !entry.album) return;
  album.key = entry.album.key;
  mergeAlbumVisuals(chatId, sender.key, entry, [
    {
      key: `${album.key}#${messageKey(raw.id)}`,
      ref: messageId(raw.id),
      load: () => download(raw),
    },
  ]);
  if (!entry.album.audio) return;
  const cached = album.request?.audioLoad;
  const audio = entry.album.audio;
  album.request = {
    msg,
    raw,
    chatId,
    sender,
    route: {
      command: { kind: "sticker" },
      text: "",
      audio: true,
      ratio: entry.ratio,
      focus: entry.focus,
    },
    quote: entry.promptId || undefined,
    album,
    audioLoad:
      cached ??
      (async () => downloadAudio(await rawById(audio))),
  };
}

export function requestAlbum(album: Album, req: Request, items?: Raw[]) {
  if (!items) album.request = req;
  const own = req.album === album;
  if (own) album.key ??= messageKey(req.raw.id);
  const prefix = own ? album.key! : messageKey(req.raw.id);
  const visuals = albumVisuals(req, items ?? album.items, prefix);
  if (req.route.audio) {
    if (req.audioLoad) {
      return serializeAlbum(album, req.chatId, async () => {
        await sendAudioVisuals(req, visuals, req.audioLoad!);
        album.request = req;
      });
    }
    const pending = peekPending(req.chatId, req.sender);
    if (pending?.need === "audio" && pending.album?.id === album.id) {
      mergeAlbumVisuals(req.chatId, req.sender.key, pending, visuals);
    }
    return;
  }
  return serializeAlbum(album, req.chatId, () => sendVisuals(req, visuals));
}

async function resolveLinkItems(req: Request, { provider, url }: Link, kind?: MediaKind): Promise<LinkItem[] | null> {
  try {
    return await provider.resolve(url, kind);
  } catch (err) {
    log.error(`Could not resolve the ${provider.name} link`, err);
    if (!isPermanentError(err)) req.retry = true;
    else await reactOnce(req, ERROR_REACTION);
    return null;
  }
}

async function linkVisuals(req: Request, link: Link): Promise<Visual[] | undefined> {
  const items = await resolveLinkItems(req, link);
  if (items?.length) return items.map((item) => ({ load: () => linkMedia(item) }));
}

async function linkStickers(req: Request, link: Link) {
  const visuals = await linkVisuals(req, link);
  if (!visuals) return;
  const base = messageKey(req.raw.id);
  for (let i = 0; i < visuals.length; i++) {
    await sticker(req, visuals[i]!.load, `${base}#${i}`);
  }
}

async function sendAudioVisuals(
  req: Request,
  visuals: Visual[],
  audio: AudioTrack | (() => Promise<Media>),
  ratio = req.route.ratio,
) {
  const entry = peekPending(req.chatId, req.sender);
  if (visuals.length && visuals.every((visual) => visual.key && isDone(visual.key))) {
    if (entry && !req.retry && pendingAudio.get(pendingKey(req.chatId, req.sender)) === entry) {
      clearPending(req);
    }
    return;
  }
  let track: AudioTrack | null;
  try {
    track = "seconds" in audio ? audio : await toStickerAudio(await audio());
  } catch (err) {
    return failedDelivery(req, err, "Could not prepare sticker audio");
  }
  if (!visuals.length) {
    if (!track) return reactOnce(req);
    return waitForStickerSource(req, { need: "visual", audio: track }, ratio);
  }
  if (req.album) req.audioLoad = track ?? undefined;
  if (!track) {
    return waitForStickerSource(req, { need: "audio", visuals }, ratio);
  }
  for (let i = 0; i < visuals.length; i++) {
    const visual = visuals[i]!;
    await sticker(req, visual.load, itemKeyOf(req, visual, i), track, ratio);
  }
  if (entry && !req.retry && pendingAudio.get(pendingKey(req.chatId, req.sender)) === entry) clearPending(req);
}

async function linkAudioSource(req: Request, link: Link): Promise<(() => Promise<Media>) | null> {
  const items = await resolveLinkItems(req, link, "audio");
  const first = items?.[0];
  if (!first) return null;
  return () => linkMedia(first.audio ?? first, "audio");
}

async function linkAudioStickers(req: Request, link: Link) {
  const items = await resolveLinkItems(req, link);
  if (!items?.length) return;
  const base = messageKey(req.raw.id);
  const pending = items
    .map((item, i) => ({ item, key: `${base}#${i}` }))
    .filter(({ key }) => !isDone(key));
  if (!pending.length) {
    clearPending(req);
    return;
  }
  const lazyVisuals: Visual[] = pending.map(({ item, key }) => ({
    key,
    load: () => linkMedia(item),
  }));
  const sharedSource = items[0]?.audio;
  if (sharedSource) {
    let shared: AudioTrack | null;
    try {
      shared = await toStickerAudio(await linkMedia(sharedSource, "audio"));
    } catch (err) {
      failedDelivery(req, err, "Could not prepare sticker audio");
      return;
    }
    if (!shared) {
      if (pending.length < items.length) {
        clearPending(req);
        return;
      }
      return waitForStickerSource(req, { need: "audio", visuals: lazyVisuals });
    }
    clearPending(req);
    for (const { item, key } of pending) {
      await sticker(req, () => linkMedia(item), key, shared);
    }
    return;
  }
  let anyAudio = false;
  let failed = false;
  for (const { item, key } of pending) {
    let media: Media;
    let track: AudioTrack | null;
    try {
      media = await linkMedia(item);
      track = await toStickerAudio(media, MAX_SECONDS);
    } catch (err) {
      failedDelivery(req, err, "Could not prepare a response");
      failed = true;
      continue;
    }
    if (!track) continue;
    if (!anyAudio) {
      clearPending(req);
      anyAudio = true;
    }
    await sticker(req, async () => media, key, track);
  }
  if (failed || anyAudio) return;
  if (pending.length < items.length) {
    clearPending(req);
    return;
  }
  return waitForStickerSource(req, { need: "audio", visuals: lazyVisuals });
}

function directAndQuotedVisuals(req: Request, quoted: Raw["quotedMsg"]) {
  const { raw, album, chatId } = req;
  const bodyLink = findLink(messageText(raw));
  const quotedLink = quoted?.type === "chat" ? findLink(messageText(quoted)) : null;
  const quotedAlbum = quoted?.type === "album" ? getAlbum(chatId, raw.quotedStanzaID ?? "") : null;
  const directVisuals: Visual[] = album
    ? albumVisuals(req, album.items)
    : hasMedia(raw)
      ? [{ load: () => download(raw) }]
      : [];
  if (quotedAlbum?.items.length === 0) {
    log.warn("Álbum fuera del historial del bot: hay que reenviarlo.");
  }
  const quotedVisuals: Visual[] = quotedAlbum
    ? albumVisuals(req, quotedAlbum.items, messageKey(raw.id))
    : hasMedia(quoted)
      ? [{ load: () => download(quoted!) }]
      : quoted?.type === "chat" && quoted.body && !quotedLink
        ? [
            {
              load: () =>
                bubble({
                  authorId: widOf(raw.quotedParticipant) || chatId,
                  stanzaId: raw.quotedStanzaID,
                  body: quoted.body!,
                  chatId,
                }),
            },
          ]
        : [];
  return { directVisuals, quotedVisuals, bodyLink, quotedLink };
}

async function audioStickerOf(req: Request) {
  const { raw, album } = req;
  const quoted = await quotedInput(req);
  if (album) album.key ??= messageKey(raw.id);
  const entry = albumPending(req.chatId, req.sender);
  if (entry && entry.promptId === req.quote && await completePendingAudio(req, entry)) return;
  const { directVisuals, quotedVisuals, bodyLink, quotedLink } = directAndQuotedVisuals(req, quoted);

  if (directVisuals.length && (hasAudio(quoted) || isVideo(quoted) || bodyLink || quotedLink)) {
    const audio = hasAudio(quoted)
      ? () => downloadAudio(quoted!)
      : isVideo(quoted)
        ? () => download(quoted!)
        : await linkAudioSource(req, (bodyLink ?? quotedLink)!);
    if (!audio) return;
    if (album) {
      req.audioLoad = audio;
      album.request = req;
    }
    return sendAudioVisuals(req, directVisuals, audio);
  }
  if (hasAudio(raw) && (quotedVisuals.length || quotedLink)) {
    const audio = () => downloadAudio(raw);
    if (quotedVisuals.length) return sendAudioVisuals(req, quotedVisuals, audio);
    const visuals = await linkVisuals(req, quotedLink!);
    if (visuals) return sendAudioVisuals(req, visuals, audio);
    return;
  }
  if (quotedVisuals.length && bodyLink) {
    const audio = await linkAudioSource(req, bodyLink);
    if (!audio) return;
    return sendAudioVisuals(req, quotedVisuals, audio);
  }
  if (hasAudio(quoted) && bodyLink) {
    const visuals = await linkVisuals(req, bodyLink);
    if (visuals) return sendAudioVisuals(req, visuals, () => downloadAudio(quoted!));
    return;
  }

  const link = bodyLink ?? quotedLink;
  if (link) return linkAudioStickers(req, link);

  const visuals = directVisuals.length ? directVisuals : quotedVisuals;
  const videoItem =
    directVisuals.length && isVideo(raw)
      ? raw
      : !directVisuals.length && isVideo(quoted)
        ? quoted!
        : null;
  const stickerItem = directVisuals.length ? raw : quoted;
  if (req.route.ratio && stickerItem?.type === "sticker" && hasAudio(stickerItem)) {
    return sendAudioVisuals(req, visuals, () => downloadAudio(stickerItem));
  }
  if (visuals.length) {
    if (videoItem) {
      const media = await download(videoItem);
      const track = await toStickerAudio(media, MAX_SECONDS);
      if (track) {
        clearPending(req);
        return sticker(req, async () => media, itemKeyOf(req, visuals[0]!, 0), track);
      }
      return waitForStickerSource(req, { need: "audio", visuals: [{ load: async () => media }] });
    }
    return waitForStickerSource(req, { need: "audio", visuals });
  }

  const audioItem = hasAudio(raw) ? raw : hasAudio(quoted) ? quoted : null;
  if (audioItem) {
    const track = await toStickerAudio(await downloadAudio(audioItem));
    if (!track) return reactOnce(req);
    return waitForStickerSource(req, { need: "visual", audio: track });
  }

  return reactOnce(req);
}

async function completePendingAudio(req: Request, entry: PendingAudio) {
  const { raw, album } = req;
  const link = entry.need === "visual" && !album && !hasMedia(raw) ? findLink(messageText(raw)) : null;
  if (entry.need === "audio" ? !hasAudio(raw) : !hasMedia(raw) && !album && !link) return false;
  const key = messageKey(raw.id);
  if (entry.replyKey && entry.replyKey !== key) return true;
  if (!entry.replyKey) entry.at = Date.now();
  entry.replyKey = key;
  const ratio = req.route.ratio ?? entry.ratio;
  const focus = req.route.focus ?? entry.focus;
  entry.ratio = ratio;
  entry.focus = focus;
  req.route.ratio = ratio;
  req.route.focus = focus;
  if (entry.need === "audio") {
    if (entry.album) entry.album.audio = messageId(raw.id);
    persistAlbum(req.chatId, req.sender.key, entry);
  }
  try {
    if (entry.need === "audio") {
      if (entry.album) {
        const target = getAlbum(req.chatId, entry.album.id);
        target.key = entry.album.key;
        target.request = req;
        req.album = target;
        req.route.ratio = ratio;
        await serializeAlbum(target, req.chatId, () =>
          sendAudioVisuals(req, entry.visuals, () => downloadAudio(raw), ratio),
        );
      } else {
        await sendAudioVisuals(req, entry.visuals, () => downloadAudio(raw), ratio);
      }
    } else if (link) {
      const visuals = await linkVisuals(req, link);
      if (visuals) await sendAudioVisuals(req, visuals, entry.audio, ratio);
    } else {
      if (album) {
        req.audioLoad = entry.audio;
        req.route.ratio = ratio;
        album.request = req;
        album.key ??= messageKey(raw.id);
      }
      const visuals = album
        ? albumVisuals(req, album.items, album.key)
        : [{ load: () => download(raw) }];
      await sendAudioVisuals(req, visuals, entry.audio, ratio);
    }
  } catch (err) {
    failedDelivery(req, err, "Could not complete the audio sticker");
  } finally {
    if (!req.retry) delete entry.replyKey;
  }
  return true;
}

export async function consumePendingAudio(
  msg: Message,
  raw: Raw,
  sender: Sender,
  chatId: string,
  album?: Album,
): Promise<Request | null> {
  const entry = albumPending(chatId, sender);
  if (!entry || !raw.quotedMsg) return null;
  const req = await requestOf(msg, raw, sender, { command: { kind: "sticker" }, text: "", audio: true });
  req.album = album;
  return req.quote === entry.promptId && await completePendingAudio(req, entry) ? req : null;
}

async function stickerOf(req: Request) {
  if (req.route.audio) return audioStickerOf(req);
  const { raw, album, chatId } = req;
  const key = `${messageKey(raw.id)}#0`;
  if (album) {
    if (album.request && messageKey(album.request.raw.id) !== messageKey(raw.id)) return;
    return requestAlbum(album, req);
  }
  if (hasMedia(raw)) return sticker(req, () => download(raw), key);
  const quoted = await quotedInput(req);
  const bodyLink = findLink(messageText(raw));
  if (quoted && hasMedia(quoted)) return sticker(req, () => download(quoted), key);
  const found = quoted?.type === "album" ? getAlbum(chatId, raw.quotedStanzaID ?? "") : null;
  if (found?.items.length === 0) {
    log.warn("Álbum fuera del historial del bot: hay que reenviarlo.");
    return hint(req, "Álbum fuera del historial del bot: reenvíalo para poder hacer el sticker.");
  }
  if (found) return requestAlbum(found, req);
  const link = bodyLink ?? findLink(messageText(quoted));
  if (link) return linkStickers(req, link);
  if (hasAttachment(raw) && raw.type === "document") return sticker(req, () => download(raw), key);
  if (hasAttachment(quoted) && quoted.type === "document") return sticker(req, () => download(quoted), key);
  if (quoted?.type !== "chat" || !quoted.body) return reactOnce(req);
  const author = { authorId: widOf(raw.quotedParticipant) || chatId, stanzaId: raw.quotedStanzaID };
  return sticker(req, () => bubble({ ...author, body: quoted.body!, chatId }), key);
}

async function mediaSource(req: Request, text: string) {
  const link = findMediaLink(text);
  if (link) return link;
  if (hasAttachment(req.raw) || hasAudio(req.raw)) return { attachment: req.raw };
  const quoted = await quotedInput(req);
  return quoted && (hasAttachment(quoted) || hasAudio(quoted))
    ? { attachment: quoted }
    : findMediaLink(messageText(quoted));
}

async function mediaReplyOf(req: Request, kind: "audio" | "video", requireRange = false) {
  const text = req.route.text + " " + messageText(req.raw);
  const range = parseRange(text);
  if (requireRange && !range) return reactOnce(req);
  const video = kind === "video";
  if (range && rangeLength(range) > (video ? MAX_CLIP_SECONDS : MAX_MEDIA_AUDIO_SECONDS))
    return hint(req, video ? CLIP_LIMIT : AUDIO_LIMIT);
  const source = await mediaSource(req, text);
  if (!source) return reactOnce(req);
  const input = "attachment" in source
    ? { load: () => (video ? download : downloadAudio)(source.attachment) }
    : "youtube" in source ? source : await resolveLinkItems(req, source, kind);
  if (!input) return;
  const { ratio, focus } = req.route;
  const crop = ratio ? { ratio, focus } : undefined;
  let invalidFlow = false;
  let permanentError = false;
  const output = { kind, range, opus: !video, crop };
  const result = await reply(req, "replies", async () => {
    try {
      return await convertMedia(input, output);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === (video ? "clip_no_video" : "clip_no_audio") || code === "clip_range") {
        invalidFlow = true;
        return null;
      }
      if (isPermanentError(error)) permanentError = true;
      throw error;
    }
  });
  if (invalidFlow) return reactOnce(req);
  if (permanentError) return reactOnce(req, ERROR_REACTION);
  return result;
}

async function celebrate(req: Request) {
  const names = await readdir(join(ASSETS, "celebration")).catch(() => []);
  const files = names.filter((name) => name.toLowerCase().endsWith(".webp")).sort();
  if (!files.length) return log.warn("No hay stickers de festejo en assets/celebration.");
  const chosen = files[Math.floor(Math.random() * files.length)]!;
  return sticker(req, () => file(assetPath("celebration", chosen), "image/webp"), `${messageKey(req.raw.id)}#0`);
}

async function status(req: Request) {
  if (!isOwner(req.sender) || isGroup(req.chatId)) return;
  const state = await connectionState().catch(() => "sin respuesta");
  const lines = [`Conexión: ${state}`, `En marcha: ${(process.uptime() / 3600).toFixed(1)} h`];
  if (config.ai) {
    lines.push(`Gasto de hoy: ${today().usd.toFixed(3)} de ${config.ai.dailyBudgetUsd} USD`);
    lines.push(`Búsquedas: ${today().searches} de ${config.ai.maxSearchesPerDay ?? "sin límite"}`);
  } else lines.push("IA: apagada");
  lines.push(`Versión: ${pkg.version}`);
  return reply(req, "replies", async () => lines.join("\n"));
}

async function conversation(req: Request) {
  const { raw } = req;
  const quoted = raw.quotedMsg;
  const quoteText = quoted?.type === "chat" && quoted.body ? await withNames(quoted.body) : "";
  const quote = quoteText ? { text: quoteText, uid: widOf(raw.quotedParticipant) } : null;
  const withImage = [raw, quoted].find((item) => imageType(item));
  const image = withImage ? await loadImage(withImage) : null;
  const types = [raw.type, quoted?.type] as (keyof typeof texts.unseen)[];
  const unseen = types.map((type) => texts.unseen[type]).find(Boolean);
  const attachment = withImage ? texts.unreadableImage : unseen;
  req.quote = messageId(raw.id);
  const at = raw.t ? raw.t * 1000 : Date.now();
  const seen = { image, attachment: image ? undefined : attachment, msgId: req.quote, at };
  return talk(req, { kind: "call", text: await withNames(req.route.text), quote, ...seen });
}

export const ACTIONS: Record<Command["kind"], (req: Request, value: string) => unknown> = {
  sticker: stickerOf,
  audioSticker: audioStickerOf,
  clip: (req) => mediaReplyOf(req, "video", true),
  video: (req) => mediaReplyOf(req, "video"),
  audio: (req) => mediaReplyOf(req, "audio"),
  celebrate,
  status,
  conversation,
  quickReplies: (req, text) => reply(req, "replies", async () => text),
  textReplies: (req, body) =>
    sticker(req, () => bubble({ body, authorId: authorOf(req), chatId: req.chatId }), `${messageKey(req.raw.id)}#0`),
  stickers: (req, name) =>
    sticker(req, () => file(assetPath("stickers", name), "image/webp"), `${messageKey(req.raw.id)}#0`),
  audios: (req, name) => reply(req, "replies", () => voiceNote(name), { sendAudioAsVoice: true }),
  mediaReply,
};
