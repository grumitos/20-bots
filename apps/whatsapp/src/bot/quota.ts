import { join } from "path";
import { DATA_DIR, config } from "../config.ts";
import { createQuota, type Limit, type Taken, type Use } from "@bots/core/quota";
import type { Sender } from "../wa/identity.ts";
import { isOwner, personRule } from "./access.ts";

export type { Taken, Use } from "@bots/core/quota";

const engine = createQuota(join(DATA_DIR, "quotas.json"));

function limitsOf(use: Use, chatId: string, sender: Sender): [string, Limit | undefined][] {
  const group = config.groups.get(chatId)?.limits ?? {};
  const chatUse = use === "replies" ? "chatReplies" : "chatConversation";
  const person = personRule(chatId, sender)[use] ?? group[use] ?? config.limits[use];
  const chat = group[chatUse] ?? config.limits[chatUse];
  return [
    [`${use}:${chatId}:${sender.key}`, person],
    [`${use}:${chatId}`, chat],
  ];
}

export function take(
  use: Use,
  chatId: string,
  sender: Sender,
): Taken | { resetAt: Date; hours: number } {
  if (isOwner(sender)) return { windows: [], last: false };
  return engine.take(limitsOf(use, chatId, sender));
}

export const refund = engine.refund;
export const resetQuotas = engine.reset;

export const limitNotice = (quota: { resetAt: Date; hours: number }) =>
  engine.limitNotice(quota, config.locale, config.timeZone);
