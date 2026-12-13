import { AttachmentBuilder, MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from "discord.js";
import { SECTIONS } from "@bots/core/config";
import { log } from "@bots/core/log";
import { createMediaReplyPool, readPoolAsset } from "@bots/core/media-replies";
import { DATA_DIR, ROOT, celebration, config, readAsset, replyOf } from "../config.ts";
import { attachmentLimit, sendVoiceMessage } from "../media.ts";
import { textSticker } from "./sticker.ts";
import type { Command } from "./types.ts";

const NO_MENTIONS = { allowedMentions: { parse: [] as const } };
const fileOf = (data: Buffer, name: string) => [new AttachmentBuilder(data, { name })];
const runMediaReply = createMediaReplyPool(DATA_DIR);

async function sendPool(interaction: ChatInputCommandInteraction, name: string) {
  const pool = config.mediaReplies.get(name);
  if (!pool) throw new Error("Respuesta no configurada.");
  await interaction.deferReply();
  return runMediaReply(name, pool, async (kind, file) => {
    const { data } = await readPoolAsset(ROOT, kind, file, attachmentLimit(interaction));
    if (kind === "audio" && pool.audioAsVoice) await sendVoiceMessage(interaction, data);
    else await interaction.editReply({ files: fileOf(data, file), ...NO_MENTIONS });
    return true;
  });
}

async function sendConfigured(interaction: ChatInputCommandInteraction, name: string) {
  if (config.mediaReplies.has(name)) return sendPool(interaction, name);
  const reply = replyOf(name);
  if (!reply) throw new Error("Respuesta no configurada.");
  if (reply.section === "quickReplies") {
    await interaction.reply({ content: reply.value, ...NO_MENTIONS });
    return true;
  }
  const maxBytes = attachmentLimit(interaction);
  await interaction.deferReply();
  if (reply.section === "textReplies") {
    const sticker = await textSticker(interaction, reply.value);
    await interaction.editReply({ files: fileOf(sticker.data, "sticker.webp"), ...NO_MENTIONS });
    return true;
  }
  const asset = await readAsset(reply.section, reply.value, maxBytes);
  await interaction.editReply({ files: fileOf(asset.data, asset.name), ...NO_MENTIONS });
  return true;
}

const celebrar: Command = {
  data: new SlashCommandBuilder()
    .setName("celebrar")
    .setDescription("Envía un recuerdo de celebración."),
  use: "replies",
  async execute(interaction) {
    const maxBytes = attachmentLimit(interaction);
    await interaction.deferReply();
    const asset = await celebration(maxBytes);
    await interaction.editReply({ files: fileOf(asset.data, asset.name), ...NO_MENTIONS });
    return true;
  },
};

const ping: Command = {
  data: new SlashCommandBuilder().setName("ping").setDescription("Comprueba que el bot responde."),
  async execute(interaction) {
    await interaction.reply({ content: "Pong.", flags: MessageFlags.Ephemeral });
  },
};

export const replyCommands: Command[] = [ping, celebrar];

export function configuredReplyCommands(reserved: Set<string>): Command[] {
  const names = new Set([...config.mediaReplies.keys(), ...SECTIONS.flatMap((section) => Object.keys(config[section]))]);
  const commands: Command[] = [];
  for (const name of names) {
    if (!/^[\p{Ll}\p{Lm}\p{Lo}\p{N}_-]{1,32}$/u.test(name) || reserved.has(name)) {
      log.warn("Respuesta de Discord ignorada por nombre inválido u ocupado: " + name);
      continue;
    }
    commands.push({
      data: new SlashCommandBuilder().setName(name).setDescription("Envía el contenido configurado para este comando."),
      use: "replies",
      execute: (interaction) => sendConfigured(interaction, name),
    });
  }
  return commands;
}
