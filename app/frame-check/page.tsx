import { FrameCheckClient } from "./frame-check-client.tsx";

export const dynamic = "force-dynamic";

// /frame-check?redirect=<realUrl>&from=<embedder origin>
//
// The one page Pi Web lets ANY origin frame (proxy.ts relaxes frame-ancestors for this path
// only). Everything else keeps the strict policy: a page that is not allowed to embed Pi Web
// is still refused by the browser. The launcher swaps its AI-window iframe to this URL when
// the real page never answers, so the user sees an explanation and a one-click way to allow
// their origin instead of Chrome's blank "refused to connect" screen.
export default async function FrameCheckPage({
  searchParams,
}: {
  searchParams: Promise<{ redirect?: string; from?: string }>;
}) {
  const params = await searchParams;
  return <FrameCheckClient redirect={params.redirect || ""} from={params.from || ""} />;
}
