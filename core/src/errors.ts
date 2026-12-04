export const botError = (code: string, message: string, cause?: unknown) =>
  Object.assign(new Error(message, { cause }), { name: "BotError", code });

export function errorDetail(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { code, status } = err as { code?: unknown; status?: unknown };
  const head = [err.name, code != null && `[${code}]`, status != null && `HTTP ${status}`];
  const title = head.filter(Boolean).join(" ");
  const cause = err.cause ? ` (causa: ${errorDetail(err.cause)})` : "";
  return `${err.message ? `${title}: ${err.message}` : title}${cause}`;
}
