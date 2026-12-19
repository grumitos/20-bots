import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type SlashCommandOptionsOnlyBuilder,
} from "discord.js";
import { findMediaLink, parseRange } from "@bots/core/clip";
import {
  addSourceOptions,
  attachmentFor,
  attachmentLimit,
  FRAMING_ERROR,
  framingOptions,
  MEDIA_LINK_ERROR,
  mediaFromSource,
  readFraming,
  readMediaSource,
  SOURCE_ERROR,
} from "../media.ts";
import type { Command } from "./types.ts";

const RANGE_ERROR = "Rango inválido. Usa algo como 1:30-1:45.";

async function send(
  kind: "video" | "audio",
  interaction: ChatInputCommandInteraction,
  rawRange: string | null,
  requireRange = false,
) {
  const invalid = async (content: string) => {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    return false;
  };
  const range = rawRange ? parseRange(rawRange) : null;
  if ((requireRange || rawRange) && !range) return invalid(RANGE_ERROR);
  const { file, url } = readMediaSource(interaction);
  if (Boolean(file) === Boolean(url)) return invalid(SOURCE_ERROR);
  if (url && !findMediaLink(url)) return invalid(MEDIA_LINK_ERROR);
  const maxBytes = attachmentLimit(interaction);
  const framing = kind === "video" ? readFraming(interaction) : undefined;
  if (framing?.invalid) return invalid(FRAMING_ERROR);
  const crop = framing?.ratio ? { ratio: framing.ratio, focus: framing.focus } : undefined;
  await interaction.deferReply();
  const media = await mediaFromSource({ file, url }, kind, range, maxBytes, crop);
  await interaction.editReply({ files: [attachmentFor(media, maxBytes)] });
  return true;
}

const base = (name: string, description: string) =>
  new SlashCommandBuilder().setName(name).setDescription(description);

const withRange = (builder: SlashCommandBuilder, required = false) =>
  builder.addStringOption((o) =>
    o.setName("rango").setDescription("Recorte temporal, por ejemplo 1:30-1:45.").setRequired(required),
  );

const withSource = (builder: SlashCommandOptionsOnlyBuilder, fileDescription: string) =>
  addSourceOptions(
    builder,
    fileDescription,
    "Enlace de YouTube, TikTok, Douyin, X o Instagram.",
  );

const clip: Command = {
  data: framingOptions(withSource(
    withRange(base("clip", "Recorta un video entre dos tiempos."), true),
    "Video adjunto.",
  )),
  use: "replies",
  execute: async (interaction) =>
    send("video", interaction, interaction.options.getString("rango", true), true),
};

const video: Command = {
  data: framingOptions(withSource(withRange(base("video", "Envía un video completo o recortado.")), "Video adjunto.")),
  use: "replies",
  execute: async (interaction) => send("video", interaction, interaction.options.getString("rango")),
};

const audio: Command = {
  data: withSource(
    withRange(base("audio", "Extrae el audio de un video.")),
    "Audio o video adjunto.",
  ),
  use: "replies",
  execute: async (interaction) => send("audio", interaction, interaction.options.getString("rango")),
};

export const mediaCommands: Command[] = [clip, video, audio];
