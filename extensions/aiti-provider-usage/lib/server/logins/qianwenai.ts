import { QIANWENAI_LOGIN_ID, loadQwenaiAuth, pollDeviceLogin, startDeviceLogin } from "../qianwenai-auth.ts";
import { registerUsageLogin } from "../usage-login.ts";
import type { UsageLoginPoll, UsageLoginStart, UsageLoginStatus } from "../usage-login.ts";

// QwenAI Token Plan console session: OAuth device flow (PKCE) against
// t.qianwenai.com. Tokens live under the extension config dir (0600) or in the
// qianwen CLI's encrypted store, which loadQwenaiAuth() reads.

function status(): UsageLoginStatus {
  const auth = loadQwenaiAuth();
  if (auth?.accessToken) {
    return {
      id: QIANWENAI_LOGIN_ID,
      providerName: "QwenAI Token Plan",
      state: "ok",
      ...(auth.user ? { user: auth.user } : {}),
      ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
    };
  }
  return {
    id: QIANWENAI_LOGIN_ID,
    providerName: "QwenAI Token Plan",
    state: "login-required",
    ...(auth?.expiresAt ? { expiresAt: auth.expiresAt } : {}),
  };
}

registerUsageLogin({
  id: QIANWENAI_LOGIN_ID,
  providerName: "QwenAI Token Plan",
  status,
  start: (): Promise<UsageLoginStart> => startDeviceLogin(),
  poll: (): Promise<UsageLoginPoll> => pollDeviceLogin(),
});