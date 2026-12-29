"use client";

import { useEffect } from "react";
import { installModalKeyboardNav } from "@/lib/modal-keyboard-nav";

/**
 * Mounts the page-wide modal dialog keyboard navigation engine once.
 * Renders nothing; all dialogs (host and extensions) share the single listener.
 */
export function ModalKeyboardNav() {
  useEffect(() => installModalKeyboardNav(document), []);
  return null;
}
