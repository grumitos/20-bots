import { createDecipheriv, createHmac, hkdfSync, timingSafeEqual } from "crypto";
import pkg from "whatsapp-web.js";
import { botError } from "@bots/core/errors";
import { LINK_MEDIA_BYTES, guardedFetch } from "@bots/core/links/guard";
import type { Media } from "@bots/core/media";
import { page } from "./client.ts";

type Keys = { directPath?: string; mediaKey?: string };
export type StickerAudio = {
  directPath?: string | null;
  deprecatedMms3Url?: string | null;
  mediaKey?: string | null;
  mediaKeyTimestamp?: number;
  filehash?: string | null;
  encFilehash?: string | null;
  size?: number;
  duration?: number;
  mimetype?: string | null;
};
export type MediaData = Keys & {
  type: string;
  body?: string;
  caption?: string;
  matchedText?: string;
  mimetype?: string;
  filename?: string;
  stickerAudio?: StickerAudio | null;
};

// Texto del mensaje: en un medio el cuerpo no es texto y el preview puede
// conservar el enlace en matchedText.
export const messageText = (data?: MediaData) =>
  [data?.type === "chat" ? data?.body : data?.caption, data?.matchedText]
    .filter(Boolean)
    .join(" ");

// Info de HKDF con la que WhatsApp deriva las claves de cada tipo (los GIF llegan como video)
const IMAGE = "WhatsApp Image Keys";
const AUDIO = "WhatsApp Audio Keys";
const INFO: Record<string, string> = {
  image: IMAGE,
  sticker: IMAGE,
  video: "WhatsApp Video Keys",
  document: "WhatsApp Document Keys",
  audio: AUDIO,
  ptt: AUDIO,
};
const VISUAL = new Set(["image", "sticker", "video"]);

export const hasAttachment = (data?: MediaData): data is MediaData & Required<Keys> =>
  Boolean(data?.directPath && data.mediaKey && Object.hasOwn(INFO, data.type));
const documentType = (data: MediaData) => {
  const type = data.mimetype?.toLowerCase().split("/")[0];
  if (type === "video" || type === "audio" || type === "image") return type;
  const extension = data.filename?.toLowerCase().split(".").at(-1);
  if (extension && /^(?:ogg|opus|mp3|m4a|aac|wav|flac)$/.test(extension)) return "audio";
  if (extension && /^(?:mp4|mov|m4v|webm|mkv|avi)$/.test(extension)) return "video";
  if (extension && /^(?:webp|gif|png|jpe?g|avif)$/.test(extension)) return "image";
};

export const isVideo = (data?: MediaData) =>
  Boolean(data && (data.type === "video" || (data.type === "document" && documentType(data) === "video")));

export const hasMedia = (data?: MediaData) =>
  Boolean(hasAttachment(data) &&
    (VISUAL.has(data.type) || (data.type === "document" && ["image", "video"].includes(documentType(data) ?? ""))));

export const hasAudio = (data?: MediaData) =>
  Boolean(
    (hasAttachment(data) && (data.type === "audio" || data.type === "ptt" ||
      (data.type === "document" && documentType(data) === "audio"))) ||
      (data?.type === "sticker" && data.stickerAudio?.directPath && data.stickerAudio.mediaKey),
  );

// Se descarga y descifra aparte: msg.downloadMedia() falla con los ids @lid
export async function download(data: MediaData): Promise<Media> {
  if (!hasAttachment(data)) {
    throw botError("media_download", `Medio no descargable (${data.type})`);
  }
  const url = new URL(data.directPath, "https://mmg.whatsapp.net");
  if (!data.directPath.startsWith("/") || data.directPath.startsWith("//") || url.origin !== "https://mmg.whatsapp.net") {
    throw botError("media_download", "Ruta de medio no válida");
  }
  // El CDN entrega el medio cifrado: carga útil + relleno AES (máx. 16) + MAC (10).
  const maxBytes = LINK_MEDIA_BYTES + 16 + 10;
  let file: Buffer;
  try {
    ({ data: file } = await guardedFetch(url, ["mmg.whatsapp.net"], { maxBytes, timeout: 120_000 }));
  } catch (err) {
    const e = err as { code?: string; message?: string };
    if (e?.code === "link_http") {
      const status = Number(e.message?.match(/HTTP (\d+)/)?.[1] ?? 0);
      const code = [403, 404, 410].includes(status) ? "media_expired" : "media_http";
      throw botError(code, `HTTP ${status}`, err);
    }
    throw err;
  }
  if (file.length <= 10) {
    throw botError("media_download", "Medio cifrado incompleto");
  }
  // IV (16 bytes), clave AES (32), clave del MAC (32) y referencia; los últimos 10 bytes son el MAC
  const mediaKey = Buffer.from(data.mediaKey, "base64");
  const keys = Buffer.from(hkdfSync("sha256", mediaKey, "", INFO[data.type]!, 112));
  const iv = keys.subarray(0, 16);
  const cipherKey = keys.subarray(16, 48);
  const macKey = keys.subarray(48, 80);
  const enc = file.subarray(0, -10);
  const mac = file.subarray(-10);
  const expectedMac = createHmac("sha256", macKey).update(iv).update(enc).digest().subarray(0, 10);
  if (!timingSafeEqual(mac, expectedMac)) {
    throw botError("media_download", "MAC inválido en el medio descargado");
  }
  const decipher = createDecipheriv("aes-256-cbc", cipherKey, iv);
  const decrypted = Buffer.concat([decipher.update(enc), decipher.final()]);
  // El relleno AES varía, así que el tope de 50 MiB se comprueba sobre la carga útil.
  if (decrypted.length > LINK_MEDIA_BYTES) {
    throw botError("link_size", `El archivo supera ${LINK_MEDIA_BYTES / 1048576} MB`);
  }
  return { data: decrypted, mimetype: data.mimetype ?? "application/octet-stream" };
}

export function downloadAudio(data: MediaData): Promise<Media> {
  if (data.type === "sticker" && data.stickerAudio?.directPath && data.stickerAudio.mediaKey) {
    return download({
      type: "audio",
      directPath: data.stickerAudio.directPath,
      mediaKey: data.stickerAudio.mediaKey,
      mimetype: data.stickerAudio.mimetype ?? "audio/ogg; codecs=opus",
    });
  }
  return download(data);
}

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;

export function imageType(data?: MediaData) {
  const mime = data?.mimetype ?? "";
  const type = mime.toLowerCase().split(";")[0]!.trim();
  const image = data?.type === "image" || data?.type === "sticker";
  return (hasMedia(data) && image && IMAGE_TYPES.find((known) => known === type)) || null;
}

const AUDIO_NAME: Record<string, string> = {
  "audio/mpeg": "audio.mp3",
  "audio/mp4": "audio.m4a",
  "audio/ogg": "audio.ogg",
};

export const toWhatsApp = (media: Media) => {
  const type = media.mimetype.toLowerCase().split(";")[0]!.trim();
  return new pkg.MessageMedia(media.mimetype, media.data.toString("base64"), AUDIO_NAME[type]);
};

function prepareSend(media: boolean) {
  const key = window.require("WAWebMsgKey");
  // whatsapp-web.js busca el mensaje recién creado por _serialized.
  if (key?.prototype && !("_serialized" in key.prototype)) {
    Object.defineProperty(key.prototype, "_serialized", {
      configurable: true,
      get(this: { $1?: string }) { return this.$1; },
    });
  }
  if (!media) return;
  // Un __x_id nulo en los medios sobrescribe la clave del mensaje.
  const api = window.WWebJS;
  const original = api.processMediaData;
  if (!original || "hidesId" in original) return;
  const patched = async (...args: unknown[]) => {
    const media = await original(...args);
    if ("__x_id" in media) Object.defineProperty(media, "__x_id", { enumerable: false });
    return media;
  };
  Object.assign(api, { processMediaData: Object.assign(patched, { hidesId: true }) });
}

export const prepareMessage = (media: boolean) => page().evaluate(prepareSend, media);
