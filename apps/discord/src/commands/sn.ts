import { readFile, writeFile } from "fs/promises";
import { join } from "path";
import {
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import { ffmpeg, withTemp } from "@bots/core/exec";
import { log } from "@bots/core/log";
import type { Media } from "@bots/core/media";
import {
  fitFilters,
  frameGeometry,
  probe,
  webpInfo,
  withStickerEncodingSlot,
  type Focus,
  type Ratio,
} from "@bots/core/webp";
import { readSource, sourceMedia, sourceOptions, STICKER_ERROR } from "./sticker.ts";
import type { Command } from "./types.ts";

const SIZE = 320;
const MAX_BYTES = 512 * 1024;
const MAX_SECONDS = 5;
const FPS = 15;
const TAG = "⭐️";
const FALLBACK_NAME = "Sticker";
const UNSAFE = /[^\p{L}\p{N} _-]/gu;
const PNG = "\x89PNG\r\n\x1a\n";

type StickerFile = { data: Buffer; name: "sticker.png" | "sticker.gif" };
type PngInfo = {
  width: number;
  height: number;
  animated: boolean;
  seconds: number;
};

// Nombre de 2 a 30 caracteres, sin rutas ni controles.
function stickerName(fileName?: string) {
  const base = fileName?.replace(/\.[^.]+$/, "") ?? "";
  const clean = base
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(UNSAFE, " ")
    .replace(/\s+/g, " ")
    .trim();
  const name = [...clean].slice(0, 30).join("").trim();
  return [...name].length >= 2 ? name : FALLBACK_NAME;
}

// ffprobe no informa la duración de un APNG: se leen los chunks fcTL y se exige
// la estructura PNG completa (IHDR, IDAT e IEND) para no aceptar un archivo truncado.
function pngInfo(data: Buffer): PngInfo | null {
  if (data.length < 8 || data.toString("latin1", 0, 8) !== PNG) return null;
  let width = 0;
  let height = 0;
  let animated = false;
  let frames = 0;
  let pixels = false;
  let ms = 0;
  let at = 8;
  let first = true;
  while (at + 12 <= data.length) {
    const size = data.readUInt32BE(at);
    const tag = data.toString("ascii", at + 4, at + 8);
    const payload = at + 8;
    if (payload + size + 4 > data.length) return null;
    if (first && tag !== "IHDR") return null;
    first = false;
    if (tag === "IHDR") {
      if (size !== 13 || width) return null;
      width = data.readUInt32BE(payload);
      height = data.readUInt32BE(payload + 4);
    } else if (tag === "IDAT") {
      pixels = true;
    } else if (tag === "acTL") {
      if (size !== 8) return null;
      animated = true;
    } else if (tag === "fcTL") {
      if (size !== 26) return null;
      frames++;
      const num = data.readUInt16BE(payload + 20);
      const den = data.readUInt16BE(payload + 22) || 100;
      ms += (num / den) * 1000;
    } else if (tag === "IEND") {
      if (size !== 0 || !width || !height || !pixels) return null;
      return { width, height, animated: animated || frames > 1, seconds: ms / 1000 };
    }
    at = payload + size + 4;
  }
  return null;
}

function gifSize(data: Buffer) {
  if (data.length < 10) return null;
  const head = data.toString("ascii", 0, 6);
  return head === "GIF87a" || head === "GIF89a"
    ? { width: data.readUInt16LE(6), height: data.readUInt16LE(8) }
    : null;
}

const within = (seconds: number) => {
  const us = Math.round(seconds * 1_000_000);
  return us > 0 && us <= MAX_SECONDS * 1_000_000;
};

async function encodeAnimated(
  input: string,
  output: string,
  filters: string[],
  palette: boolean,
) {
  const graph = palette
    ? `[0:v]${filters.join(",")},split[a][b];[a]palettegen=stats_mode=diff:reserve_transparent=1[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:alpha_threshold=128[v]`
    : null;
  await ffmpeg([
    "-i", input,
    "-an",
    "-t", String(MAX_SECONDS),
    ...(graph ? ["-filter_complex", graph, "-map", "[v]"] : ["-vf", filters.join(",")]),
    "-c:v", "apng",
    "-plays", "0",
    "-f", "apng",
    output,
  ]);
}

async function render(media: Media, ratio?: Ratio, focus?: Focus): Promise<StickerFile> {
  return withTemp(async (dir) => {
    const input = join(dir, "input");
    const output = join(dir, "sticker.png");
    await writeFile(input, media.data);
    const info = await probe(input, media.mimetype, webpInfo(media.data));
    if (!info.width || !info.height) throw new Error("Medio sin imagen");

    const isPng = media.data.toString("latin1", 0, 8) === PNG;
    const png = isPng ? pngInfo(media.data) : null;
    if (isPng && !png) throw new Error("PNG incompleto");
    const gif = gifSize(media.data);
    const pass =
      !ratio &&
      media.data.length <= MAX_BYTES &&
      (png
        ? png.width === SIZE && png.height === SIZE && (!png.animated || within(png.seconds))
        : gif
          ? gif.width === SIZE &&
            gif.height === SIZE &&
            info.width === SIZE &&
            info.height === SIZE &&
            (!info.animated || within(info.duration))
          : false);
    if (pass) return { data: media.data, name: png ? "sticker.png" : "sticker.gif" };

    const geometry = await frameGeometry(input, info, ratio, focus);

    if (!info.animated) {
      await ffmpeg([
        "-i", input,
        "-an",
        "-frames:v", "1",
        "-vf", [...geometry.crop, ...fitFilters(geometry, info, ratio, SIZE)].join(","),
        "-c:v", "png",
        "-pix_fmt", "rgba",
        output,
      ]);
      const data = await readFile(output);
      const out = pngInfo(data);
      if (!out || out.width !== SIZE || out.height !== SIZE || out.animated) {
        throw new Error("Sticker estático inválido");
      }
      return { data, name: "sticker.png" };
    }

    const sourceFps = info.fps > 0 ? info.fps : FPS;
    const duration = info.duration > 0 ? info.duration : (png?.seconds ?? 0);
    const minFps = duration > 0 ? Math.max(1, Math.ceil(2 / Math.min(duration, MAX_SECONDS))) : 2;
    const startFps = Math.max(minFps, Math.min(FPS, Math.round(sourceFps)));
    const middleFps = Math.max(minFps, Math.floor(startFps / 2));
    const profiles = [
      { fps: startFps, side: SIZE, palette: false },
      { fps: startFps, side: SIZE, palette: true },
      { fps: middleFps, side: SIZE, palette: true },
      { fps: minFps, side: SIZE, palette: true },
      { fps: minFps, side: 192, palette: true },
      { fps: minFps, side: 128, palette: true },
    ].filter(
      (profile, index, all) =>
        all.findIndex(
          (other) =>
            other.fps === profile.fps &&
            other.side === profile.side &&
            other.palette === profile.palette,
        ) === index,
    );

    for (const profile of profiles) {
      const filters = [
        ...geometry.crop,
        `fps=${profile.fps}`,
        ...fitFilters(geometry, info, ratio, profile.side, SIZE),
      ];
      await encodeAnimated(input, output, filters, profile.palette);
      const data = await readFile(output);
      const out = pngInfo(data);
      if (
        data.length <= MAX_BYTES &&
        out?.width === SIZE &&
        out.height === SIZE &&
        out.animated &&
        within(out.seconds)
      ) {
        return { data, name: "sticker.png" };
      }
    }
    throw new Error("No se pudo ajustar el sticker animado");
  });
}

const execute: Command["execute"] = async (interaction) => {
  const guild = interaction.guild;
  if (!guild || !interaction.memberPermissions?.has(PermissionFlagsBits.CreateGuildExpressions)) {
    await interaction.reply({ content: STICKER_ERROR, flags: MessageFlags.Ephemeral });
    return false;
  }

  const source = readSource(interaction);
  if (source.problem) {
    await interaction.reply({ content: source.problem, flags: MessageFlags.Ephemeral });
    return false;
  }

  const name = source.file ? stickerName(source.file.name) : FALLBACK_NAME;
  let created = false;
  try {
    await interaction.deferReply();
    const media = await sourceMedia(source);
    const file = await withStickerEncodingSlot(() => render(media, source.ratio, source.focus));
    await guild.stickers.create({
      file: { attachment: file.data, name: file.name },
      name,
      tags: TAG,
    });
    created = true;
    await interaction.editReply({ content: `Sticker **${name}** creado.` });
    return true;
  } catch (err) {
    log.warn("/sn falló", err);
    if (created) return true;
    await interaction.editReply({ content: STICKER_ERROR }).catch(() => undefined);
    return false;
  }
};

export const sn: Command = {
  use: "replies",
  data: sourceOptions(
    new SlashCommandBuilder()
      .setName("sn")
      .setDescription("Crea un sticker nativo en el servidor.")
      .setContexts(InteractionContextType.Guild)
      .setDefaultMemberPermissions(PermissionFlagsBits.CreateGuildExpressions),
  ),
  execute,
};
