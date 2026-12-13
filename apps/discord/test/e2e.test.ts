import { expect, test } from "bun:test";
import type { AttachmentBuilder, ChatInputCommandInteraction, InteractionEditReplyOptions } from "discord.js";
import { ffmpeg, withTemp } from "@bots/core/exec";
import { webpInfo } from "@bots/core/webp";
import { sticker } from "../src/commands/sticker.ts";

async function attachmentSticker(input: Buffer, mimetype: string, proportion?: string) {
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response(new Uint8Array(input), { headers: { "content-type": mimetype } }),
  });

  let reply: InteractionEditReplyOptions | undefined;
  const interaction = {
    options: {
      getAttachment: () => ({ url: `http://localhost:${server.port}/input`, contentType: mimetype }),
      getString: (name: string) => name === "proporcion" ? proportion ?? null : null,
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
  return file!.attachment as Buffer;
}

test("/sticker convierte un PNG adjunto en un WebP de 512×512", async () => {
  // Imagen rectangular real: el flujo debe rellenarla hasta el cuadrado del perfil
  const png = await withTemp(async (dir) => {
    const file = `${dir}/in.png`;
    await ffmpeg(["-f", "lavfi", "-i", "testsrc=size=160x90:rate=1", "-frames:v", "1", file]);
    return Buffer.from(await Bun.file(file).arrayBuffer());
  });
  const webp = await attachmentSticker(png, "image/png");
  expect(webpInfo(webp)).toMatchObject({ width: 512, height: 512, animated: false });
});

test("/sticker con proporcion 1:1 recorta un WebP animado transparente", async () => {
  // Dos fotogramas de 400 ms en un lienzo rectangular de 160×90.
  const input = Buffer.from(
    "UklGRqIAAABXRUJQVlA4WAoAAAASAAAAnwAAWQAAQU5JTQYAAAAAAAAAAABBTk1GNgAAAAkAAAcAAEAAADwAAJABAANWUDhMHQAAAC9AAA8QDxDzH/MfDDJpm8y/6HrYFdH/AFBVtUcMAEFOTUY4AAAAJgAABwAAQQAAPAAAkAEAAFZQOEwfAAAAL0EADxAPEDH/8x8MM23bWCp/yguHXRH9DwBXVe0jBgA=",
    "base64",
  );
  const webp = await attachmentSticker(input, "image/webp", "1:1");
  expect(webpInfo(webp)).toMatchObject({ width: 512, height: 512, animated: true, hasAlpha: true });
});
