import { configureAi } from "@bots/core/ai/settings";
import { DATA_DIR, config } from "../config.ts";

// Une el motor del core con la configuración viva de WhatsApp: watchConfig cambia locale y zona
configureAi({
  dataDir: DATA_DIR,
  locale: () => config.locale,
  timeZone: () => config.timeZone,
  settings: () => config.ai,
});

export * from "@bots/core/ai/store";
export { today } from "@bots/core/ai/spend";
