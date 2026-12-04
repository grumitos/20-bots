import type {
  ChatInputCommandInteraction,
  ContextMenuCommandBuilder,
  SlashCommandBuilder,
} from "discord.js";
import type { Use } from "@bots/core/quota";

export type Command<T = ChatInputCommandInteraction> = {
  data: Pick<SlashCommandBuilder | ContextMenuCommandBuilder, "name" | "toJSON">;
  use?: Use;
  execute: (interaction: T, last?: boolean) => Promise<boolean | void>;
};
