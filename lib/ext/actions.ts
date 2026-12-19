/**
 * actions — the shortcut registry's commands (VS Code's commands, JetBrains'
 * actions): a stable id, a title, the category path the editor renders as a
 * tree, and the code that runs it.
 *
 * Bindings point at actions, never at closures, so a binding declared in a
 * manifest can name an action that is registered later (the extension's client
 * bundle materializes on the first press). Ownership is enforced here: only
 * "core" may own host ids, and an extension's actions must live under
 * `ext.<extId>.`; a binding may only target a public action or one of its own.
 */

/** What an action receives when a keybinding (or a palette row) runs it. */
export interface KeyActionContext {
  /** The keydown that triggered it; absent for palette/menu runs. */
  event?: KeyboardEvent;
  /** Arguments from a user binding, when the action takes them. */
  args?: unknown;
}

export interface KeyAction {
  id: string;
  /** Display title; `i18n:<key>` is resolved by the host in the editor. */
  title: string;
  /** Tree path in the editor, e.g. ["Composer", "Model"]. */
  category: string[];
  /**
   * Returns false when it did nothing (refused: no session, already open).
   * Throwing is contained: the dispatcher logs and carries on.
   */
  run(context: KeyActionContext): unknown;
  /** Extra availability condition, ANDed with the binding's own `when`. */
  when?: string;
  /**
   * Whether other owners (a keymap extension, the user) may bind this action.
   * Host actions default to true; extension actions to false.
   */
  public?: boolean;
}

export interface RegisteredKeyAction extends KeyAction {
  /** "core" for the host's own actions, else the extension id. */
  owner: string;
  public: boolean;
}

const actions = new Map<string, RegisteredKeyAction>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn("[pi-web] keybinding action listener failed:", error);
    }
  }
}

/** The id prefix an extension must use for its own actions. */
export function extensionActionPrefix(extId: string): string {
  return `ext.${extId}.`;
}

/**
 * Registers an action. `owner` is the caller's id: "core" for the host, else
 * the extension id (the client ctx supplies it, so an extension cannot claim
 * another's actions). Returns a disposer.
 */
export function registerKeyAction(
  owner: string,
  action: KeyAction,
): () => void {
  const id = typeof action?.id === "string" ? action.id.trim() : "";
  if (!id) throw new Error("keybinding action: id is required");
  if (owner !== "core" && !id.startsWith(extensionActionPrefix(owner))) {
    throw new Error(`keybinding action "${id}": an extension's action id must start with "${extensionActionPrefix(owner)}"`);
  }
  const registered: RegisteredKeyAction = {
    ...action,
    id,
    owner,
    category: Array.isArray(action.category) ? action.category.filter((part) => typeof part === "string" && part) : [],
    public: owner === "core" ? action.public !== false : action.public === true,
  };
  actions.set(id, registered);
  notify();
  return () => {
    if (actions.get(id) !== registered) return;
    actions.delete(id);
    notify();
  };
}

/** Test seam / extension shutdown: drops every action of one owner. */
export function unregisterKeyActionsOf(owner: string): void {
  let changed = false;
  for (const [id, action] of actions) {
    if (action.owner !== owner) continue;
    actions.delete(id);
    changed = true;
  }
  if (changed) notify();
}

export function getKeyAction(id: string): RegisteredKeyAction | undefined {
  return actions.get(id);
}

export function listKeyActions(): RegisteredKeyAction[] {
  return [...actions.values()];
}

export function subscribeKeyActions(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Test seam. */
export function resetKeyActions(): void {
  actions.clear();
  notify();
}

/**
 * Whether `owner` may bind `command`: its own action, or a public one (host
 * actions, and whatever an extension explicitly marked public).
 */
export function canBind(owner: string, command: string): boolean {
  const action = actions.get(command);
  if (!action) return command.startsWith(extensionActionPrefix(owner)) || owner === "core";
  return action.owner === owner || action.public;
}

/**
 * Runs an action. Never throws: a missing action (extension not loaded yet) and
 * a throwing one both log once and report false, so one broken action cannot
 * kill the keyboard.
 */
export async function runKeyAction(id: string, context: KeyActionContext = {}): Promise<boolean> {
  const action = actions.get(id);
  if (!action) {
    warnOnce(`keybinding action "${id}" is not registered (extension not loaded?)`);
    return false;
  }
  try {
    const result = await action.run(context);
    return result !== false;
  } catch (error) {
    console.warn(`[pi-web] keybinding action "${id}" failed:`, error);
    return false;
  }
}

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[pi-web] ${message}`);
}

/** Test seam for the warn-once bookkeeping. */
export function resetKeyActionWarnings(): void {
  warned.clear();
}