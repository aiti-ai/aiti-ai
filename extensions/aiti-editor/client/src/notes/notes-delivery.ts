/**
 * aiti-editor · notes delivery: numbered text + marked copy -> chat composer (never sends).
 *
 * Images go as attachments first; with @ file delivery the PNG is saved to cache by this
 * extension's server and its absolute path is written into the text. Without a composer
 * only the text is delivered.
 */
import { addImages, appendText, apiUrl, extSvc } from "../host-shim";
import type { NotesDelivery } from "./notes-model";

export type NotesDeliveryResult = {
  text: boolean;
  image: "attached" | "saved" | "failed" | "none";
  /** Absolute path saved by @ file delivery. */
  path?: string;
};

function base64Of(file: File): Promise<string> {
  return file.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  });
}

async function saveMarked(file: File): Promise<string | null> {
  try {
    const res = await fetch(apiUrl("/notes/save"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: await base64Of(file), mimeType: file.type, name: file.name })
    });
    const body = await res.json().catch(() => null) as { ok?: boolean; path?: string } | null;
    return body && body.ok === true && typeof body.path === "string" ? body.path : null;
  } catch {
    return null;
  }
}

function focusComposer(): void {
  const service = extSvc<{ get: (name: string) => unknown }>("pi-web.composer");
  const focus = service?.get("focusComposer");
  if (typeof focus === "function") {
    try { (focus as () => void)(); } catch { /* the composer may have unmounted */ }
  }
}

/** Attach the marked copy and append the numbered text; never sends. */
export async function deliverNotes(args: {
  text: string;
  image?: File | null;
  delivery: NotesDelivery;
}): Promise<NotesDeliveryResult> {
  let text = args.text;
  let image: NotesDeliveryResult["image"] = "none";
  let path: string | undefined;
  if (args.image) {
    if (args.delivery === "attach") {
      image = addImages([args.image]) ? "attached" : "failed";
    } else {
      const saved = await saveMarked(args.image);
      if (saved) {
        image = "saved";
        path = saved;
        text += `\n[annotated copy] @${saved}`;
      } else {
        image = "failed";
      }
    }
  }
  const textSent = appendText(text);
  if (textSent) focusComposer();
  return { text: textSent, image, ...(path ? { path } : {}) };
}
