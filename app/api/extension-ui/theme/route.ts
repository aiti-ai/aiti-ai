import { NextResponse } from "next/server";
import { extensionUiTerminalColors } from "@/lib/extension-ui-theme";

export const dynamic = "force-dynamic";
// Reads the theme this process loaded at startup (a module-level singleton).
export const runtime = "nodejs";

// GET /api/extension-ui/theme - the terminal colours an extension panel defaults to.
// An extension writes its own theme's colours; a line that sets only a background leaves the
// text in the terminal's default foreground, so the page needs the same theme's text colour
// (see lib/extension-ui-theme.ts). Cheap and read-only: one small JSON.
export async function GET() {
  return NextResponse.json(extensionUiTerminalColors(), { headers: { "Cache-Control": "no-store" } });
}
