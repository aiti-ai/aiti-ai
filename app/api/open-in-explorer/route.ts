import { stat } from "fs/promises";
import { resolve } from "path";
import { NextResponse } from "next/server";
import { desktopHost } from "@/lib/desktop-session";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { fileManagerPlatform, isFileManagerSupported, isLoopbackHost, launchFileManager } from "@/lib/open-in-file-manager";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Why this request cannot raise a window on the server's desktop. */
type FileManagerReason = "remote" | "unsupported-platform" | "no-desktop-session" | "no-bridge";

/** Whether the request may raise a window at all: the browser, and the platform. */
function requestGuard(request: Request): FileManagerReason | null {
  if (!isLoopbackHost(request.headers.get("host"))) return "remote";
  if (!isFileManagerSupported(process.platform)) return "unsupported-platform";
  return null;
}

/**
 * Whether the server has a desktop to put a window on. Probed once and cached
 * (desktop-session.ts): a service-started server often sits outside the desktop
 * session — Windows session 0, a Linux service without DISPLAY — where the
 * window would open nowhere anyone can see it.
 */
async function desktopProblem(): Promise<FileManagerReason | null> {
  const host = await desktopHost();
  return host.kind === "none" ? host.reason : null;
}

/** Lets the sidebar pick the button label and disable it when unavailable. */
export async function GET(request: Request) {
  const blocked = requestGuard(request);
  const reason = blocked ?? await desktopProblem();
  // Under WSL this is "win32": Explorer answers, so the button names it.
  return NextResponse.json({ supported: reason === null, reason, platform: fileManagerPlatform() });
}

/**
 * `{ cwd }` opens the session workspace in the OS file manager; `{ reveal }`
 * shows a file or folder selected in its folder (a file row's menu).
 */
export async function POST(request: Request) {
  try {
    const blocked = requestGuard(request);
    if (blocked) {
      return NextResponse.json({ error: blocked }, { status: 403 });
    }

    const body = await request.json() as { cwd?: unknown; reveal?: unknown };
    const reveal = typeof body.reveal === "string" && body.reveal.trim() !== "";
    const requested = reveal ? body.reveal : body.cwd;
    if (typeof requested !== "string" || !requested.trim()) {
      return NextResponse.json({ error: "cwd-required" }, { status: 400 });
    }
    const target = resolve(requested);
    // Authorize before touching the path, so a location outside the allowed
    // roots answers 403 whether or not it exists — and before probing a desktop
    // a refused request has no business waking.
    const roots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(target, roots)) {
      return NextResponse.json({ error: "access-denied" }, { status: 403 });
    }
    const isDirectory = (await stat(target)).isDirectory();
    if (!reveal && !isDirectory) {
      return NextResponse.json({ error: "not-a-directory" }, { status: 400 });
    }

    // A desktop that cannot be reached is a state of the server, not of the
    // request: 503, while "not this machine" and "no file manager" are 403.
    const problem = await desktopProblem();
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 503 });
    }

    await launchFileManager(target, process.platform, process.env, reveal);
    return NextResponse.json({ opened: true });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
