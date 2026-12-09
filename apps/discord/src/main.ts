import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  type ChatInputCommandInteraction,
  type MessageContextMenuCommandInteraction,
} from "discord.js";
import { log } from "@bots/core/log";
import type { Taken } from "@bots/core/quota";
import { conversationCommands, startConversation } from "./commands/conversation.ts";
import { mediaCommands } from "./commands/media.ts";
import { ping } from "./commands/ping.ts";
import { configuredReplyCommands, replyCommands } from "./commands/replies.ts";
import { sn } from "./commands/sn.ts";
import { closeBrowser, s, sticker, stickerMessage } from "./commands/sticker.ts";
import type { Command } from "./commands/types.ts";
import { config, limitNotice, mayUse, refund, take } from "./config.ts";

type SlashInteraction = ChatInputCommandInteraction;
type MenuInteraction = MessageContextMenuCommandInteraction;
type AnyInteraction = SlashInteraction | MenuInteraction;
type AnyCommand = Command<SlashInteraction> | Command<MenuInteraction>;

const slashCommands: Command<SlashInteraction>[] = [
  ping,
  sticker,
  s,
  sn,
  ...mediaCommands,
  ...replyCommands,
  ...conversationCommands,
];
slashCommands.push(...configuredReplyCommands(new Set(slashCommands.map((c) => c.data.name))));
const menuCommands: Command<MenuInteraction>[] = [stickerMessage];
const commands: AnyCommand[] = [...slashCommands, ...menuCommands];
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

async function reject(interaction: AnyInteraction) {
  const content = "No se pudo completar el comando.";
  const reply = interaction.deferred || interaction.replied
    ? interaction.editReply({ content })
    : interaction.reply({ content, flags: MessageFlags.Ephemeral });
  await reply.catch(() => undefined);
}

async function run<T extends AnyInteraction>(handler: Command<T>, interaction: T) {
  let accepted = false;
  let taken: Taken | null = null;
  try {
    if (!mayUse(interaction)) {
      await reject(interaction);
      return;
    }
    if (handler.use) {
      const reservation = take(handler.use, interaction);
      if ("resetAt" in reservation) {
        await interaction.reply({
          content: limitNotice(reservation),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      taken = reservation;
    }
    accepted = (await handler.execute(interaction, taken?.last)) === true;
  } catch (err) {
    log.error(`/${interaction.commandName} falló`, err);
    await reject(interaction);
  } finally {
    if (taken && !accepted) refund(taken);
  }
}

client.once(Events.ClientReady, async (ready) => {
  try {
    const { commands: registry } = ready.application;
    const data = commands.map((command) => {
      const json = command.data.toJSON();
      if (config.guildId) delete json.contexts;
      return json;
    });
    await (config.guildId ? registry.set(data, config.guildId) : registry.set(data));
    log.ok(`Conectado como ${ready.user.tag}`);
  } catch (err) {
    log.error("No se pudieron registrar los comandos", err);
  }
  if (config.ai) startConversation();
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isChatInputCommand()) {
    const handler = slashCommands.find((command) => command.data.name === interaction.commandName);
    if (handler) await run(handler, interaction);
  } else if (interaction.isMessageContextMenuCommand()) {
    const handler = menuCommands.find((command) => command.data.name === interaction.commandName);
    if (handler) await run(handler, interaction);
  }
});

client.on(Events.Error, (err) => log.error("Error del cliente de Discord", err));

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`Cerrando Discord bot (${signal})...`);
  await Promise.race([Promise.allSettled([closeBrowser(), client.destroy()]), Bun.sleep(10_000)]);
  process.exit(0);
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => void shutdown(signal));
}

await client.login(config.token);
