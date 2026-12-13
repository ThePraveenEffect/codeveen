# SelfSeed engine (ported 8 Dec 2026)

Verbatim port of the drawing engine from ~/Work/selfseed/src/engine
(types, doc, camera, selection, snap, hitTest, history, pen, render,
svg, text, align, groups, zorder). Pure TypeScript, no UI imports —
CodeVeen panels (DrawingView/Toolbar/Layers/Properties) sit on top.
Saved format is SelfSeed DesignFile JSON, so drawings stay portable
between SelfSeed and CodeVeen. Do not edit engine files casually:
fix in SelfSeed first, then re-port, so the two never drift.
