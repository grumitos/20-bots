import { MessageFlags, SlashCommandBuilder } from "discord.js";
import type { Command } from "./types.ts";

export const ping: Command = {
  data: new SlashCommandBuilder().setName("ping").setDescription("Comprueba que el bot responde."),
  async execute(interaction) {
    await interaction.reply({ content: "Pong.", flags: MessageFlags.Ephemeral });
  },
};
