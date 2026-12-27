/**
 * Programmatic API for hosts that run the layer inside their own process
 * (SDK-based sessions). Most carriers only need the `-e` entry:
 *
 *   spawn("pi", ["--mode", "rpc", "-e", require.resolve("@aiti-ai/pi-rpc-ui-bridge/entry")], {
 *     env: { ...env, PI_RPC_UI_SOCKET: socketPath },
 *   })
 *
 * and then speak the frame protocol on that socket (see README.md).
 */
export {
  installRpcUiBridge,
  activate,
  deactivate,
  isInstalled,
  REQ_CHANNEL,
  RES_CHANNEL,
  CLOSED_CHANNEL,
} from "./rpc-ui-bridge.ts";
export type { UiFrame, UiAnswer } from "./rpc-ui-bridge.ts";
