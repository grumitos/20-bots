import { join } from "node:path";
import {
  AttachmentBuilder,
  MessageFlags,
  Routes,
  type Attachment,
  type ChatInputCommandInteraction,
  type SlashCommandOptionsOnlyBuilder,
} from "discord.js";
import { convertMedia, findMediaLink, type Range } from "@bots/core/clip";
import { botError } from "@bots/core/errors";
import { ffmpeg, withTemp } from "@bots/core/exec";
import { findLink, linkMedia } from "@bots/core/links";
import { LINK_MEDIA_BYTES, readBody } from "@bots/core/links/guard";
import { log } from "@bots/core/log";
import type { Media } from "@bots/core/media";
import { parseFocus, parseRatio, type Crop } from "@bots/core/webp";

export const SOURCE_ERROR = "Indica un archivo o un enlace, solo uno.";
export const STICKER_LINK_ERROR =
  "Enlace no soportado. Sube el archivo o usa TikTok, Douyin, X, Instagram o un comentario de YouTube.";
export const MEDIA_LINK_ERROR =
  "Enlace no soportado. Sube el archivo o usa YouTube, TikTok, Douyin, X o Instagram.";

const ATTACHMENT_BYTES = 8 * 1024 * 1024;
export function attachmentLimit(interaction: Pick<ChatInputCommandInteraction, "attachmentSizeLimit">) {
  const value = interaction.attachmentSizeLimit;
  return Number.isFinite(value) && value > 0 ? value : ATTACHMENT_BYTES;
}

const mime = (value: string | null) => value?.split(";")[0]!.trim();
const tooBig = (maxBytes: number) =>
  botError("discord_size", `El archivo supera ${(maxBytes / 1048576).toFixed(1).replace(/\.0$/, "")} MB.`);
const invalidLink = (message = STICKER_LINK_ERROR) => botError("discord_link", message);
const linkOf = (text: string) => {
  const link = findLink(text);
  if (!link) throw invalidLink();
  return link;
};

export function addSourceOptions(
  builder: SlashCommandOptionsOnlyBuilder,
  fileDescription: string,
  urlDescription: string,
) {
  return builder
    .addAttachmentOption((o) => o.setName("archivo").setDescription(fileDescription))
    .addStringOption((o) => o.setName("url").setDescription(urlDescription));
}

export const FRAMING_ERROR = "La proporción debe ser algo como 1:1 o 16:9.";

export function framingOptions(builder: SlashCommandOptionsOnlyBuilder) {
  return builder
    .addStringOption((o) => o.setName("proporcion").setDescription("Recorte, por ejemplo 1:1 o 16:9."))
    .addStringOption((o) => o.setName("encuadre").setDescription("Arriba, centro, abajo o 0-100 %."));
}

export function readFraming(interaction: ChatInputCommandInteraction) {
  const text = interaction.options.getString("proporcion");
  const ratio = parseRatio(text);
  return { ratio, focus: parseFocus(interaction.options.getString("encuadre")), invalid: Boolean(text && !ratio) };
}

export function readMediaSource(interaction: ChatInputCommandInteraction): {
  file: Attachment | null;
  url: string | null;
} {
  const url = interaction.options.getString("url")?.trim();
  return { file: interaction.options.getAttachment("archivo"), url: url || null };
}

export async function fromAttachment({ url, contentType, size }: Attachment, maxBytes = LINK_MEDIA_BYTES): Promise<Media> {
  if (size > maxBytes) throw tooBig(maxBytes);
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw botError("discord_http", `No se pudo descargar el adjunto (HTTP ${res.status}).`);
  }
  const empty = () => botError("discord_http", "No se pudo descargar el adjunto (sin cuerpo).");
  const { data, type } = await readBody(res, {
    maxBytes,
    tooBig: () => tooBig(maxBytes),
    empty,
  });
  const mimetype = mime(contentType) || mime(type) || "application/octet-stream";
  return { data, mimetype };
}

export async function getLinkItems(text: string) {
  const link = linkOf(text);
  const items = await link.provider.resolve(link.url);
  if (!items.length) throw botError("discord_link", "El enlace no contiene medios.");
  return items;
}

export async function fromLink(text: string): Promise<Media> {
  const [item] = await getLinkItems(text);
  return linkMedia(item!);
}

export async function mediaFromSource(
  source: { file: Attachment | null; url: string | null },
  kind: "video" | "audio",
  range: Range | null,
  maxBytes: number,
  crop?: Crop,
): Promise<Media> {
  const { file, url } = source;
  const output = { kind, range, maxBytes, crop };
  if (file) return convertMedia({ load: () => fromAttachment(file) }, output);
  const link = findMediaLink(url!);
  if (!link) throw invalidLink(MEDIA_LINK_ERROR);
  const input = "youtube" in link ? link : await link.provider.resolve(link.url, kind);
  return convertMedia(input, output);
}

const MEDIA_NAMES: Record<string, string> = {
  "audio/mpeg": "audio.mp3",
  "audio/ogg": "audio.ogg",
  "audio/aac": "audio.aac",
  "audio/mp4": "audio.m4a",
};

export function attachmentFor(media: Media, maxBytes: number): AttachmentBuilder {
  if (media.data.length > maxBytes) throw tooBig(maxBytes);
  const type = media.mimetype.split(";")[0]!.trim().toLowerCase();
  return new AttachmentBuilder(media.data, { name: MEDIA_NAMES[type] ?? "video.mp4" });
}

async function voiceMetadata(data: Buffer) {
  const rate = 4000;
  return withTemp(async (dir) => {
    const input = join(dir, "audio.ogg");
    const output = join(dir, "waveform.pcm");
    await Bun.write(input, data);
    await ffmpeg(["-i", input, "-map", "0:a:0", "-ac", "1", "-ar", String(rate), "-f", "s16le", output]);
    const pcm = Buffer.from(await Bun.file(output).arrayBuffer());
    const samples = pcm.length / 2;
    if (samples === 0) throw botError("clip_no_audio", "El audio de Discord está vacío.");
    const points = Math.min(256, Math.ceil(samples / (rate / 10)));
    const waveform = Buffer.alloc(points);
    for (let i = 0; i < points; i++) {
      let peak = 0;
      const end = Math.floor((i + 1) * samples / points);
      for (let j = Math.floor(i * samples / points); j < end; j++) {
        peak = Math.max(peak, Math.abs(pcm.readInt16LE(j * 2)));
      }
      waveform[i] = Math.round(peak * 255 / 32768);
    }
    return { duration_secs: samples / rate, waveform: waveform.toString("base64") };
  });
}

export async function sendVoiceMessage(interaction: ChatInputCommandInteraction, input: Buffer) {
  const maxBytes = Math.min(attachmentLimit(interaction), 25 * 1024 * 1024 - 4096);
  const { data } = await convertMedia({ load: async () => ({ data: input, mimetype: "application/octet-stream" }) }, {
    kind: "audio", opus: true, maxBytes, maxSeconds: 20 * 60,
  });
  const metadata = await voiceMetadata(data);
  const filename = "audio.ogg";
  // La nota de voz se crea en el canal. La respuesta diferida solo indica que el audio se está preparando.
  await interaction.client.rest.post(Routes.channelMessages(interaction.channelId), {
    body: {
      flags: MessageFlags.IsVoiceMessage,
      nonce: interaction.id,
      enforce_nonce: true,
      attachments: [{ id: 0, filename, ...metadata }],
    },
    files: [{ data, name: filename, contentType: "audio/ogg" }],
  });
  await interaction.deleteReply().catch((err) => log.warn("No se pudo borrar la respuesta provisional del audio", err));
}
