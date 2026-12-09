import {
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type Attachment,
  type ChatInputCommandInteraction,
} from "discord.js";
import pkg from "../../package.json" with { type: "json" };
import { available, converse, type Image, type Job } from "@bots/core/ai/ai";
import { startMaintenance } from "@bots/core/ai/maintenance";
import texts from "@bots/core/ai/prompts.json" with { type: "json" };
import { configureAi } from "@bots/core/ai/settings";
import { overBudget, today } from "@bots/core/ai/spend";
import { threadIds } from "@bots/core/ai/store";
import { log } from "@bots/core/log";
import { config, isOwner } from "../config.ts";
import { fromAttachment } from "../media.ts";
import type { Command } from "./types.ts";

configureAi({
  dataDir: config.dataDir,
  locale: () => config.locale,
  timeZone: () => config.timeZone,
  settings: () => config.ai,
});

const LIMIT = 2000;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const UNAVAILABLE = "No se pudo completar el comando.";
type ImageType = Image["media_type"];

function chunks(text: string) {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > LIMIT) {
    const window = rest.slice(0, LIMIT);
    const end = Math.max(
      window.lastIndexOf("\n\n"),
      window.lastIndexOf("\n"),
      window.lastIndexOf(". "),
      window.lastIndexOf("? "),
      window.lastIndexOf("! "),
      window.lastIndexOf(" "),
    );
    const cut = end > LIMIT / 2 ? end + 1 : LIMIT;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function imageOf(attachment: Attachment | null): Promise<Image | null> {
  const type = attachment?.contentType?.split(";")[0]?.trim().toLowerCase();
  if (!attachment || !type || !IMAGE_TYPES.has(type)) return null;
  try {
    const media = await fromAttachment(attachment, 4 * 1024 * 1024);
    return { media_type: type as ImageType, data: media.data.toString("base64") };
  } catch (err) {
    log.warn("No se pudo descargar la imagen para la IA", err);
    return null;
  }
}

async function talk(interaction: ChatInputCommandInteraction, last = false) {
  await interaction.deferReply();
  if (!available() || overBudget()) {
    await interaction.deleteReply().catch(() => undefined);
    return false;
  }
  const text = interaction.options.getString("pregunta", true).trim();
  if (!text) {
    await interaction.deleteReply().catch(() => undefined);
    return false;
  }
  const attachment = interaction.options.getAttachment("imagen");
  const image = await imageOf(attachment);
  const name = interaction.user.displayName || interaction.user.username;
  const job: Job = {
    chatId: interaction.channelId,
    userId: interaction.user.id,
    name,
    isOwner: isOwner(interaction),
    uid: interaction.user.id,
    kind: "call",
    logged: false,
    last,
    replyMax: 12000,
    text,
    image,
    imageBy: name,
    attachment: attachment && !image ? texts.unreadableImage : undefined,
    at: Date.now(),
  };
  const answer = await converse(job);
  if (!answer) {
    await interaction.deleteReply().catch(() => undefined);
    return false;
  }
  const parts = chunks(answer);
  await interaction.editReply({ content: parts[0]!, allowedMentions: { parse: [] } });
  for (const part of parts.slice(1)) {
    try {
      await interaction.followUp({ content: part, allowedMentions: { parse: [] } });
    } catch (err) {
      log.warn("No se pudo enviar el resto de la respuesta de la IA", err);
      break;
    }
  }
  return true;
}

const consciencia: Command = {
  data: new SlashCommandBuilder()
    .setName("consciencia")
    .setDescription("Conversación con IA, con memoria y tope de gasto diario.")
    .addStringOption((option) =>
      option.setName("pregunta").setDescription("Lo que quieres decirle.").setRequired(true),
    )
    .addAttachmentOption((option) =>
      option.setName("imagen").setDescription("Imagen opcional."),
    ),
  use: "conversation",
  execute: talk,
};

const estado: Command = {
  data: new SlashCommandBuilder()
    .setName("estado")
    .setDescription("Muestra el estado del bot.")
    .setContexts(InteractionContextType.Guild),
  use: "replies",
  async execute(interaction) {
    const permissions = interaction.memberPermissions;
    const admin =
      permissions?.has(PermissionFlagsBits.Administrator) ||
      permissions?.has(PermissionFlagsBits.ManageGuild);
    if (!isOwner(interaction) && !admin) {
      await interaction.reply({ content: UNAVAILABLE, flags: MessageFlags.Ephemeral });
      return false;
    }
    const state = interaction.client?.isReady() ? "CONNECTED" : "sin respuesta";
    const lines = [`Conexión: ${state}`, `En marcha: ${(process.uptime() / 3600).toFixed(1)} h`];
    if (config.ai) {
      const spent = today();
      lines.push(`Gasto de hoy: ${spent.usd.toFixed(3)} de ${config.ai.dailyBudgetUsd} USD`);
      lines.push(`Búsquedas: ${spent.searches} de ${config.ai.maxSearchesPerDay ?? "sin límite"}`);
    } else lines.push("IA: apagada");
    lines.push(`Versión: ${pkg.version}`);
    await interaction.reply({
      content: lines.join("\n"),
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return true;
  },
};

let started = false;

export function startConversation() {
  if (started) return;
  started = true;
  startMaintenance(() => threadIds().filter((id): id is string => Boolean(id)));
}

export const conversationCommands: Command[] = config.ai ? [consciencia, estado] : [estado];
