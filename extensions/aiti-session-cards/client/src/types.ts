/** 会话请求卡插槽契约（与宿主 lib/ext/types.ts SessionRequestPayload/SessionRequestAnswer 同形——
 *  扩展仓外，类型级文档；结构以宿主为准）。 */

export interface SessionRequestQuestion {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
}

export interface SessionRequestPayload {
  requestId: string;
  /** 路由键：interaction:plan_approval / interaction:ask_user / interaction:open_url /
   *  interaction:generic / permission / provider_headers / 后端自定义。 */
  kind: string;
  family: "interaction" | "permission" | "provider_headers";
  capability: string;
  toolName?: string;
  prompt?: string;
  plan?: string;
  url?: string;
  launchUrl?: string;
  questions?: SessionRequestQuestion[];
  input?: unknown;
  options?: Array<{ optionId?: string; kind?: string; name?: string }>;
  /** Permission mode in effect (host projection; absent = backend does not report one). */
  permissionMode?: string;
  /** Modes the agent declares — non-empty is the contract for the session-permission row. */
  permissionModes?: Array<{ id: string; name?: string; description?: string }>;
  captchaConfig?: { sceneId: string; prefix: string; region: string };
  providerId?: string;
  modelRef?: string;
  reason?: "model-request" | "captcha-retry";
}

export interface SessionRequestAnswer {
  /** "switch_mode" switches the session mode without answering (the card stays up). */
  action: "accept" | "decline" | "switch_mode";
  answers?: Record<string, string | string[]>;
  message?: string;
  optionId?: string;
  /** Switch the session mode before answering (accept) or instead of answering (switch_mode). */
  permissionMode?: string;
  captchaVerifyParam?: string;
  error?: string;
}

export interface SessionRequestCardProps {
  request: SessionRequestPayload;
  respond: (answer: SessionRequestAnswer) => Promise<boolean>;
}
