// xterm.js theme (Crown Night, matching the editor). An xterm
// ITheme object — data for the terminal API, not CSS classes — so
// it lives in .ts, out of the .tsx UI-token ratchet's way.
import type { ITheme } from "@xterm/xterm";

export const terminalTheme: ITheme = {
  background: "#0c0d11",
  foreground: "#d7dbe3",
  cursor: "#e45a3a",
  selectionBackground: "#e45a3a55",
  black: "#0c0d11",
  red: "#f87171",
  green: "#3ecf8e",
  yellow: "#f0ab9a",
  blue: "#6eb6ff",
  magenta: "#a78bfa",
  cyan: "#5eead4",
  white: "#d7dbe3",
  brightBlack: "#5a6272",
  brightRed: "#f87171",
  brightGreen: "#3ecf8e",
  brightYellow: "#f07a5c",
  brightBlue: "#7eb8ff",
  brightMagenta: "#c4a1ff",
  brightCyan: "#5eead4",
  brightWhite: "#eef0f4",
};
