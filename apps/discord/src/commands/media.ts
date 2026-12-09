import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type SlashCommandOptionsOnlyBuilder,
} from "discord.js";
import { parseRange, type Range } from "@bots/core/clip";
import { botError } from "@bots/core/errors";
import {
  addSourceOptions,
  attachmentFor,
  attachmentLimit,
  FRAMING_ERROR,
  framingOptions,
  mediaFromSource,
  readFraming,
  readMediaSource,
  SOURCE_ERROR,
} from "../media.ts";
import type { Command } from "./types.ts";

const rangeOf = (raw: string | null, required: boolean): Range | null => {
  if (!raw) {
    if (required) throw botError("clip_range", "Invalid range.");
    return null;
  }
  const range = parseRange(raw);
  if (!range) throw botError("clip_range", "Invalid range.");
  return range;
};

async function send(
  kind: "video" | "audio",
  interaction: ChatInputCommandInteraction,
  range: Range | null,
) {
  const { file, url } = readMediaSource(interaction);
  if (Boolean(file) === Boolean(url)) {
    await interaction.reply({ content: SOURCE_ERROR, flags: MessageFlags.Ephemeral });
    return false;
  }
  const maxBytes = attachmentLimit(interaction);
  const framing = kind === "video" ? readFraming(interaction) : undefined;
  if (framing?.invalid) {
    await interaction.reply({ content: FRAMING_ERROR, flags: MessageFlags.Ephemeral });
    return false;
  }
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
    "Enlace de YouTube, TikTok, X o Instagram.",
  );

const clip: Command = {
  data: framingOptions(withSource(
    withRange(base("clip", "Recorta un video entre dos tiempos."), true),
    "Video adjunto.",
  )),
  use: "replies",
  execute: async (interaction) =>
    send(
      "video",
      interaction,
      rangeOf(interaction.options.getString("rango", true), true),
    ),
};

const video: Command = {
  data: framingOptions(withSource(withRange(base("video", "Envía un video completo o recortado.")), "Video adjunto.")),
  use: "replies",
  execute: async (interaction) => send("video", interaction, rangeOf(interaction.options.getString("rango"), false)),
};

const audio: Command = {
  data: withSource(
    withRange(base("audio", "Extrae el audio de un video.")),
    "Audio o video adjunto.",
  ),
  use: "replies",
  execute: async (interaction) =>
    send(
      "audio",
      interaction,
      rangeOf(interaction.options.getString("rango"), false),
    ),
};

export const mediaCommands: Command[] = [clip, video, audio];
