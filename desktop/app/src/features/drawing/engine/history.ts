// Undo / redo — a stack of document snapshots, LLD section 6.
// Every change pushes the old document; Ctrl+Z pops it back.

import type { DesignFile } from "./types";

export class History {
  private undoStack: DesignFile[] = [];
  private redoStack: DesignFile[] = [];
  private static readonly MAX = 100;

  push(doc: DesignFile): void {
    this.undoStack.push(structuredClone(doc));
    if (this.undoStack.length > History.MAX) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  undo(current: DesignFile): DesignFile | null {
    const prev = this.undoStack.pop();
    if (!prev) return null;
    this.redoStack.push(structuredClone(current));
    return prev;
  }

  redo(current: DesignFile): DesignFile | null {
    const next = this.redoStack.pop();
    if (!next) return null;
    this.undoStack.push(structuredClone(current));
    return next;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }
}
