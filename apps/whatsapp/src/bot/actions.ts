import { readdir, readFile } from "fs/promises";
import { join } from "path";
import type { Message } from "whatsapp-web.js";
import pkg from "../../package.json" with { type: "json" };
import { loadImage, talk, withNames } from "../ai/followup.ts";
import texts from "@bots/core/ai/prompts.json" with { type: "json" };
import { formatStatus } from "@bots/core/ai/spend";
import { DATA_DIR, ROOT, config } from "../config.ts";
import { safeAssetPath } from "@bots/core/config";
import { errorDetail } from "@bots/core/errors";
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
  MAX_CATCHUP_MS, PENDING_TTL_MS, getAlbum, isDone, markDone, readAlbumRef, writeAlbumRef, type Album,
} from "./handle.ts";
import { limitNotice, refund, take, type Use } from "./quota.ts";
import type { Route } from "./route.ts";

type AudioSource = AudioTrack | (() => Promise<Media>);
type Base = { msg: Message; raw: Raw; chatId: string; sender: Sender; route: Route };
type Extra = {
  quote?: string;
  notified?: boolean;
  noRefund?: boolean;
  retry?: boolean;
  album?: Album;
  audioLoad?: AudioSource;
};
export type Request = Base & Extra;
type Options = SendOptions;
type Make = (last: boolean) => Promise<string | Media | null>;
type Sent = (id: string | null) => void;
type Delivery = { kind: "sent"; id: string } | { kind: "skipped" | "uncertain" };
type Visual = { key?: string; load: () => Promise<Media>; ref?: string };
type PendingSource = { need: "audio"; visuals: Visual[] } | { need: "visual"; audio: AudioTrack };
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
  "media_expired", "media_download", "clip_no_video", "clip_no_audio", "clip_range", "clip_long",
  "clip_large", "clip_live", "clip_permanent", "sticker_size", "audio_sticker_unsupported",
  "link_host", "link_redirects", "link_size", "twitter", "tiktok", "douyin", "instagram", "youtube",
]);

function isPermanentError(err: unknown) {
  const e = err as { code?: string; message?: string };
  if (e?.code && PERMANENT_ERRORS.has(e.code)) return true;
  if (typeof e?.code === "string" && e.code.startsWith("ai_")) {
    const code = Number(e.code.slice(3));
    return Number.isFinite(code) && isPermanentHttp(code);
  }
  if (e?.code === "link_http" || e?.code === "media_http") {
    return isPermanentHttp(Number(e.message?.match(/HTTP (\d+)/)?.[1] ?? 0));
  }
  return false;
}

const pendingKey = (chatId: string, sender: Sender) => `${chatId}:${sender.key}`;
const isExpired = (at: number, hasReply: boolean) => Date.now() - at > (hasReply ? MAX_CATCHUP_MS : PENDING_TTL_MS);

function peekPending(chatId: string, sender: Sender) {
  for (const [key, entry] of pendingAudio) {
    if (isExpired(entry.at, Boolean(entry.replyKey))) pendingAudio.delete(key);
  }
  return pendingAudio.get(pendingKey(chatId, sender));
}

function clearPending(req: Request) {
  const key = pendingKey(req.chatId, req.sender);
  pendingAudio.delete(key);
  if (readAlbumRef(key)) writeAlbumRef(key, null);
}

const clearIfSame = (req: Request, entry: PendingAudio | undefined) => {
  if (entry && !req.retry && pendingAudio.get(pendingKey(req.chatId, req.sender)) === entry) clearPending(req);
};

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

const albumChild = async (id: string) => download(await rawById(id));

function albumPending(chatId: string, sender: Sender, albumId?: string) {
  const key = pendingKey(chatId, sender);
  const entry = peekPending(chatId, sender);
  if (entry) return !albumId || (entry.need === "audio" && entry.album?.id === albumId) ? entry : undefined;
  const ref = readAlbumRef(key);
  if (!ref || (albumId && ref.album !== albumId)) return undefined;
  if (isExpired(ref.at, Boolean(ref.reply))) {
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

function mergeAlbumVisuals(chatId: string, senderKey: string, entry: PendingAudio & { need: "audio" }, visuals: Visual[]) {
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
  if (!req.quote) return known;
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
    return use === "conversation" ? Promise.resolve({ kind: "skipped" }) : noticeOnce(req, limitNotice(taken));
  }
  const prepared = Promise.resolve().then(() => prepare(taken.last)).then(
    (payload) => ({ payload }),
    (err) => failedDelivery(req, err, "Could not prepare a response"),
  );
  return enqueue(req.chatId, async () => {
    const ready = await prepared;
    let result: Delivery = "kind" in ready ? ready : { kind: "skipped" };
    if ("payload" in ready && ready.payload != null) {
      result = await deliver(req, ready.payload, { ...options, quotedMessageId: messageId(req.raw.id) });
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

const hint = (req: Request, text: string) =>
  enqueue(req.chatId, () => deliver(req, text, { quotedMessageId: messageId(req.raw.id) }));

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
      log.warn("Could not react to a message", err);
      return { kind: "skipped" };
    }
  });
}

async function waitForStickerSource(req: Request, source: PendingSource, ratio = req.route.ratio) {
  const text = source.need === "audio" ? WAITING_AUDIO : WAITING_VISUAL;
  const key = pendingKey(req.chatId, req.sender);
  const album = req.album;
  if (album) album.key ??= messageKey(req.raw.id);
  if (album && source.need === "audio") {
    const found = albumPending(req.chatId, req.sender, album.id);
    const entry: PendingAudio & { need: "audio" } = found?.need === "audio"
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
    const prompt = await hint(req, text);
    if (prompt.kind === "sent") {
      entry.promptId = prompt.id;
      persistAlbum(req.chatId, req.sender.key, entry);
    } else if (prompt.kind === "uncertain" && pendingAudio.get(key) === entry) {
      pendingAudio.delete(key);
    }
    return;
  }
  const prompt = await hint(req, text);
  if (prompt.kind === "sent") {
    pendingAudio.set(key, { ...source, at: Date.now(), ratio, focus: req.route.focus, promptId: prompt.id });
  }
}

const itemKeyOf = (req: Request, v: Visual, i: number) => v.key ?? `${messageKey(req.raw.id)}#${i}`;

const sticker = async (req: Request, load: () => Promise<Media>, key?: string, audio?: AudioTrack, ratio = req.route.ratio) => {
  if (key && isDone(key)) return;
  let exceedsLimits = false;
  let permanentError = false;
  const result = await reply(
    req,
    "replies",
    async () => toSticker(await load(), ratio, req.route.focus).catch((err) => {
      exceedsLimits = err?.code === "sticker_size";
      permanentError = !exceedsLimits && isPermanentError(err);
      throw err;
    }),
    audio ? { ...STICKER, stickerAudio: audio } : STICKER,
    () => key && markDone(key),
  );
  if (exceedsLimits) await noticeOnce(req, "No pude generar el sticker dentro de los límites de WhatsApp.");
  else if (permanentError) await reactOnce(req, ERROR_REACTION);
  return result;
};

const file = async (path: string, mimetype: string) => ({ data: await readFile(path), mimetype });

// Una nota de voz: WhatsApp espera Ogg con Opus y este tipo exacto
const voiceNote = (name: string) => file(safeAssetPath(ASSETS, "audios", name), "audio/ogg; codecs=opus");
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
export const albumItemKey = (req: Request, item: Raw) => `${req.album?.key ?? messageKey(req.raw.id)}#${messageKey(item.id)}`;

// Cola propia del álbum: una clave distinta del destinatario real evita mezclarse con los envíos.
const serializeAlbum = (album: Album, chatId: string, task: () => Promise<unknown>) =>
  enqueue(`album:${chatId}:${album.id}`, task);

const visualOf = (item: Raw, prefix: string): Visual => ({
  key: `${prefix}#${messageKey(item.id)}`,
  ref: messageId(item.id),
  load: () => download(item),
});

const albumVisuals = (req: Request, items: Raw[], prefix = req.album?.key ?? messageKey(req.raw.id)): Visual[] =>
  items.map((item) => visualOf(item, prefix));

// Las fotos que siguen llegando se suman al mismo pendiente y a su ficha.
export function adoptAlbumItem(album: Album, msg: Message, raw: Raw, sender: Sender, chatId: string) {
  const entry = albumPending(chatId, sender, album.id);
  if (entry?.need !== "audio" || !entry.album) return;
  album.key = entry.album.key;
  mergeAlbumVisuals(chatId, sender.key, entry, [visualOf(raw, album.key)]);
  if (!entry.album.audio || album.request?.audioLoad) return;
  const audio = entry.album.audio;
  album.request = {
    msg, raw, chatId, sender, album,
    route: { command: { kind: "sticker" }, text: "", audio: true, ratio: entry.ratio, focus: entry.focus },
    audioLoad: async () => downloadAudio(await rawById(audio)),
  };
}

export function requestAlbum(album: Album, req: Request, items?: Raw[]) {
  if (!items) album.request = req;
  const own = req.album === album;
  if (own) album.key ??= messageKey(req.raw.id);
  const visuals = albumVisuals(req, items ?? album.items, own ? album.key! : messageKey(req.raw.id));
  if (req.route.audio) {
    if (req.audioLoad) {
      return serializeAlbum(album, req.chatId, () => sendAudioVisuals(req, visuals, album.request?.audioLoad ?? req.audioLoad!));
    }
    const pending = peekPending(req.chatId, req.sender);
    if (pending?.need === "audio" && pending.album?.id === album.id) mergeAlbumVisuals(req.chatId, req.sender.key, pending, visuals);
    return;
  }
  return serializeAlbum(album, req.chatId, async () => {
    for (const visual of visuals) await sticker(req, visual.load, visual.key);
  });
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
  for (let i = 0; i < visuals.length; i++) await sticker(req, visuals[i]!.load, `${base}#${i}`);
}

async function tryStep<T>(req: Request, task: () => Promise<T>, context: string): Promise<{ value: T } | null> {
  try {
    return { value: await task() };
  } catch (err) {
    failedDelivery(req, err, context);
    if (isPermanentError(err)) await reactOnce(req, ERROR_REACTION);
    return null;
  }
}

async function sendAudioVisuals(req: Request, visuals: Visual[], audio: AudioSource, ratio = req.route.ratio) {
  const entry = peekPending(req.chatId, req.sender);
  if (visuals.length && visuals.every((v) => v.key && isDone(v.key))) {
    clearIfSame(req, entry);
    return;
  }
  const loaded = await tryStep(
    req,
    async () => ("seconds" in audio ? audio : toStickerAudio(await audio())),
    "Could not prepare sticker audio",
  );
  if (!loaded) return;
  const track = loaded.value;
  if (!visuals.length) {
    return track ? waitForStickerSource(req, { need: "visual", audio: track }, ratio) : reactOnce(req);
  }
  if (req.album) req.audioLoad = track ?? undefined;
  if (!track) {
    if (visuals.some((v) => v.key && isDone(v.key))) {
      clearIfSame(req, entry);
      return;
    }
    return waitForStickerSource(req, { need: "audio", visuals }, ratio);
  }
  for (let i = 0; i < visuals.length; i++) {
    const visual = visuals[i]!;
    await sticker(req, visual.load, itemKeyOf(req, visual, i), track, ratio);
  }
  clearIfSame(req, entry);
}

function runAudio(req: Request, visuals: Visual[], audio: AudioSource, ratio = req.route.ratio) {
  if (!req.album) return sendAudioVisuals(req, visuals, audio, ratio);
  req.audioLoad = audio;
  req.album.request = req;
  return serializeAlbum(req.album, req.chatId, () => sendAudioVisuals(req, visuals, audio, ratio));
}

async function linkAudioSource(req: Request, link: Link): Promise<(() => Promise<Media>) | null> {
  const items = await resolveLinkItems(req, link, "audio");
  const first = items?.[0];
  return first ? () => linkMedia(first.audio ?? first, "audio") : null;
}

async function linkAudioStickers(req: Request, link: Link) {
  const items = await resolveLinkItems(req, link);
  if (!items?.length) return;
  const base = messageKey(req.raw.id);
  const visuals: Visual[] = items.map((item, i) => ({ key: `${base}#${i}`, load: () => linkMedia(item) }));
  if (items[0]!.audio) {
    return sendAudioVisuals(req, visuals, () => linkMedia(items[0]!.audio!, "audio"));
  }
  const pending = visuals.filter(({ key }) => !isDone(key!));
  if (!pending.length) {
    clearPending(req);
    return;
  }
  let anyAudio = false;
  let failed = false;
  for (const { key, load } of pending) {
    const loaded = await tryStep(req, async () => {
      const media = await load();
      return { media, track: await toStickerAudio(media, MAX_SECONDS) };
    }, "Could not prepare a response");
    if (!loaded) { failed = true; continue; }
    if (!loaded.value.track) continue;
    if (!anyAudio) { clearPending(req); anyAudio = true; }
    await sticker(req, async () => loaded.value.media, key, loaded.value.track);
  }
  if (failed || anyAudio) return;
  if (pending.length < items.length) clearPending(req);
  else return waitForStickerSource(req, { need: "audio", visuals });
}

const quotedBubble = (req: Request, body: string) => () =>
  bubble({ authorId: widOf(req.raw.quotedParticipant) || req.chatId, stanzaId: req.raw.quotedStanzaID, body, chatId: req.chatId });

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
  if (quotedAlbum?.items.length === 0) log.warn("Álbum fuera del historial del bot: hay que reenviarlo.");
  const quotedVisuals: Visual[] = quotedAlbum
    ? albumVisuals(req, quotedAlbum.items, messageKey(raw.id))
    : hasMedia(quoted)
      ? [{ load: () => download(quoted!) }]
      : quoted?.type === "chat" && quoted.body && !quotedLink
        ? [{ load: quotedBubble(req, quoted.body) }]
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

  const pair: { visuals: Visual[] | Link; audio: (() => Promise<Media>) | Link } | null =
    directVisuals.length && (hasAudio(quoted) || isVideo(quoted) || bodyLink || quotedLink)
      ? { visuals: directVisuals, audio: hasAudio(quoted) ? () => downloadAudio(quoted!) : isVideo(quoted) ? () => download(quoted!) : (bodyLink ?? quotedLink)! }
      : hasAudio(raw) && (quotedVisuals.length || quotedLink)
        ? { visuals: quotedVisuals.length ? quotedVisuals : quotedLink!, audio: () => downloadAudio(raw) }
        : quotedVisuals.length && bodyLink
          ? { visuals: quotedVisuals, audio: bodyLink }
          : hasAudio(quoted) && bodyLink
            ? { visuals: bodyLink, audio: () => downloadAudio(quoted!) }
            : null;
  if (pair) {
    const visuals = Array.isArray(pair.visuals) ? pair.visuals : await linkVisuals(req, pair.visuals);
    const audio = typeof pair.audio === "function" ? pair.audio : await linkAudioSource(req, pair.audio);
    if (visuals && audio) return runAudio(req, visuals, audio);
    return;
  }

  const link = bodyLink ?? quotedLink;
  if (link) return linkAudioStickers(req, link);

  const visuals = directVisuals.length ? directVisuals : quotedVisuals;
  const videoItem = !album && directVisuals.length && isVideo(raw) ? raw : !directVisuals.length && isVideo(quoted) ? quoted! : null;
  const stickerItem = directVisuals.length ? raw : quoted;
  if (req.route.ratio && stickerItem?.type === "sticker" && hasAudio(stickerItem)) {
    return sendAudioVisuals(req, visuals, () => downloadAudio(stickerItem));
  }
  if (visuals.length) {
    if (!videoItem) return waitForStickerSource(req, { need: "audio", visuals });
    const loaded = await tryStep(req, async () => {
      const media = await download(videoItem);
      return { media, track: await toStickerAudio(media, MAX_SECONDS) };
    }, "Could not prepare sticker audio");
    if (!loaded) return;
    const { media, track } = loaded.value;
    if (track) {
      clearPending(req);
      return sticker(req, async () => media, itemKeyOf(req, visuals[0]!, 0), track);
    }
    return waitForStickerSource(req, { need: "audio", visuals: [{ load: async () => media }] });
  }

  const audioItem = hasAudio(raw) ? raw : hasAudio(quoted) ? quoted : null;
  if (audioItem) return sendAudioVisuals(req, [], () => downloadAudio(audioItem));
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
  entry.ratio = req.route.ratio = ratio;
  entry.focus = req.route.focus = focus;
  if (entry.need === "audio") {
    if (entry.album) entry.album.audio = messageId(raw.id);
    persistAlbum(req.chatId, req.sender.key, entry);
  }
  try {
    if (entry.need === "audio") {
      if (entry.album) {
        const target = getAlbum(req.chatId, entry.album.id);
        target.key = entry.album.key;
        req.album = target;
      }
      await runAudio(req, entry.visuals, () => downloadAudio(raw), ratio);
    } else {
      const visuals = link
        ? await linkVisuals(req, link)
        : album
          ? albumVisuals(req, album.items, (album.key ??= messageKey(raw.id)))
          : [{ load: () => download(raw) }];
      if (visuals) await runAudio(req, visuals, entry.audio, ratio);
    }
  } catch (err) {
    failedDelivery(req, err, "Could not complete the audio sticker");
  } finally {
    if (!req.retry) delete entry.replyKey;
  }
  return true;
}

export async function consumePendingAudio(msg: Message, raw: Raw, sender: Sender, chatId: string, album?: Album): Promise<Request | null> {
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
  return sticker(req, quotedBubble(req, quoted.body), key);
}

async function mediaSource(req: Request, text: string) {
  const link = findMediaLink(text);
  if (link) return link;
  if (hasAttachment(req.raw) || hasAudio(req.raw)) return { attachment: req.raw };
  const quoted = await quotedInput(req);
  return quoted && (hasAttachment(quoted) || hasAudio(quoted)) ? { attachment: quoted } : findMediaLink(messageText(quoted));
}

async function mediaReplyOf(req: Request, kind: "audio" | "video", requireRange = false) {
  const text = req.route.text + " " + messageText(req.raw);
  const range = parseRange(text);
  if (requireRange && !range) return reactOnce(req);
  const video = kind === "video";
  if (range && rangeLength(range) > (video ? MAX_CLIP_SECONDS : MAX_MEDIA_AUDIO_SECONDS)) {
    return hint(req, video ? CLIP_LIMIT : AUDIO_LIMIT);
  }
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
  return sticker(req, () => file(safeAssetPath(ASSETS, "celebration", chosen), "image/webp"), `${messageKey(req.raw.id)}#0`);
}

async function status(req: Request) {
  if (!isOwner(req.sender) || isGroup(req.chatId)) return;
  const state = await connectionState().catch(() => "sin respuesta");
  return reply(req, "replies", async () => formatStatus(state, pkg.version));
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
  const at = raw.t ? raw.t * 1000 : Date.now();
  return talk(req, { kind: "call", text: await withNames(req.route.text), quote, image, attachment: image ? undefined : attachment, msgId: messageKey(raw.id), at });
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
    sticker(req, () => file(safeAssetPath(ASSETS, "stickers", name), "image/webp"), `${messageKey(req.raw.id)}#0`),
  audios: (req, name) => reply(req, "replies", () => voiceNote(name), { sendAudioAsVoice: true }),
  mediaReply,
};
