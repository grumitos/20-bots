# 20-bots — Agent Instructions

- **External Binaries**: Requires `ffmpeg >= 9.0` (animated sticker cropping), `yt-dlp` (with `YTDLP_COOKIES_FILE`/`YTDLP_PYTHON`/`YTDLP_DENO`), and Chrome/Chromium (`CHROME_PATH`).
- **Scope & Tests**: Architecture is independent of `fly-desk`. Keep one E2E test file per app (`apps/discord/test/e2e.test.ts` for `/sticker` PNG→WebP; `apps/whatsapp/test/e2e.test.ts` baseline). Run `bun install --frozen-lockfile`, `bun run check`, `bun run test`.
- **Governance**: `D:\Dev\VPS\AGENTS.md`, `D:\Vault\AGENTS.md`.
