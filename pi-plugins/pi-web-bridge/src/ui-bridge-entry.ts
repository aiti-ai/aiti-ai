/**
 * Standalone -e entry for the rpc-ui-bridge UI layer (synced copy;
 * authoritative source: the @aiti-ai/pi-rpc-ui-bridge package).
 *
 * aiti-pi-agent injects this file with `-e` into `pi --mode rpc` subprocesses
 * so the layer installs even where the full pi-web-bridge package is not
 * loaded. The implementation lives in ./rpc-ui-bridge.ts — the same module the
 * bridge imports — and the Symbol.for guard makes double installs (bridge +
 * this entry) a no-op. See aiti-dev docs/pi-rpc-ui-bridge-plan.md.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installRpcUiBridge } from "./rpc-ui-bridge.ts";

export default function uiBridgeEntry(pi: ExtensionAPI): void {
  installRpcUiBridge(pi as never);
}
