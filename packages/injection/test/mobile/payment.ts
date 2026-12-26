import type { Context } from "@softprobe/injection/mobile";

export function decline(ctx: Context<string>) {
  return ctx.operation === "authorize"
    ? ctx.reply(402, { code: "CARD_DECLINED" })
    : ctx.fail("Unexpected payment operation");
}
