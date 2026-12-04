import { expect, test } from "bun:test";
import type { AttachmentBuilder, ChatInputCommandInteraction, InteractionEditReplyOptions } from "discord.js";
import { ffmpeg, withTemp } from "@bots/core/exec";
import { webpInfo } from "@bots/core/webp";
import { sticker } from "../src/commands/sticker.ts";

test("/sticker convierte un PNG adjunto en un WebP de 512×512", async () => {
  // Imagen rectangular real: el flujo debe rellenarla hasta el cuadrado del perfil
  const png = await withTemp(async (dir) => {
    const file = `${dir}/in.png`;
    await ffmpeg(["-f", "lavfi", "-i", "testsrc=size=160x90:rate=1", "-frames:v", "1", file]);
    return Buffer.from(await Bun.file(file).arrayBuffer());
  });
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response(png, { headers: { "content-type": "image/png" } }),
  });

  let reply: InteractionEditReplyOptions | undefined;
  const interaction = {
    options: {
      getAttachment: () => ({ url: `http://localhost:${server.port}/in.png`, contentType: "image/png" }),
      getString: () => null,
    },
    deferReply: async () => {},
    editReply: async (options: InteractionEditReplyOptions) => (reply = options),
  } as unknown as ChatInputCommandInteraction;

  try {
    await sticker.execute(interaction);
  } finally {
    await server.stop(true);
  }

  expect(reply?.content).toBeUndefined();
  const [file] = reply!.files as AttachmentBuilder[];
  expect(file!.name).toBe("sticker.webp");
  expect(webpInfo(file!.attachment as Buffer)).toMatchObject({ width: 512, height: 512, animated: false });
});
