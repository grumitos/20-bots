import { log } from "../log.ts";
import { check } from "./ai.ts";
import { tick } from "./memory.ts";

// Cadencia común: comprobar la clave al arrancar y cerrar/resumir conversaciones cada 2 minutos
export function startMaintenance(chatIds: () => string[]) {
  void check();
  return setInterval(() => {
    tick(chatIds()).catch((err) => log.error("No se pudo atender la IA", err));
  }, 120_000);
}
