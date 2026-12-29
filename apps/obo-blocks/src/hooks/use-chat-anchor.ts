import { useState, useCallback, useEffect, useMemo } from "react";

/** Rendered size of the avatar, in px. */
export const AVATAR_SIZE = 88;

/** Breathing room between the avatar and the panel it unfolds into. */
const GAP = 14;
/** Keeps the panel from touching the viewport edge. */
const MARGIN = 8;
/** Pointer travel still counted as a click rather than a drag. */
const TAP_SLOP = 5;

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

export interface PanelPlacement {
  x: number;
  y: number;
  /** transform-origin in panel-local px, aimed at the avatar. */
  originX: number;
  originY: number;
  side: "left" | "right";
  vertical: "up" | "down";
}

/**
 * Owns the avatar's position and derives where the chat panel should unfold.
 *
 * The avatar is the anchor: the panel has no position of its own, it is always
 * placed relative to the character and always opens toward the middle of the
 * screen, so an avatar parked in any corner still has room for its panel.
 */
export function useChatAnchor(panelWidth: number, panelHeight: number) {
  const [viewport, setViewport] = useState({ w: 0, h: 0 });
  const [avatarPos, setAvatarPos] = useState({ x: -1, y: -1 });
  const [isDragging, setIsDragging] = useState(false);

  // Track the viewport and keep the avatar inside it as the window changes.
  useEffect(() => {
    const sync = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      setViewport({ w, h });
      setAvatarPos((prev) =>
        prev.x < 0
          ? { x: w - AVATAR_SIZE - 24, y: h - AVATAR_SIZE - 24 } // first paint: bottom-right
          : {
              x: clamp(prev.x, 0, Math.max(0, w - AVATAR_SIZE)),
              y: clamp(prev.y, 0, Math.max(0, h - AVATAR_SIZE)),
            }
      );
    };

    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  const placement = useMemo<PanelPlacement>(() => {
    const cx = avatarPos.x + AVATAR_SIZE / 2;
    const cy = avatarPos.y + AVATAR_SIZE / 2;

    // Unfold toward screen centre: an avatar on the right half opens leftward,
    // one on the bottom half opens upward. In a corner both apply, which is
    // what keeps a cornered avatar's panel pointing inward.
    const side: "left" | "right" = cx > viewport.w / 2 ? "left" : "right";
    const vertical: "up" | "down" = cy > viewport.h / 2 ? "up" : "down";

    const rawX =
      side === "left" ? avatarPos.x - GAP - panelWidth : avatarPos.x + AVATAR_SIZE + GAP;
    // Align the panel edge with the avatar rather than centring it, so the two
    // read as one object hinged at the character.
    const rawY = vertical === "up" ? avatarPos.y + AVATAR_SIZE - panelHeight : avatarPos.y;

    const x = clamp(rawX, MARGIN, Math.max(MARGIN, viewport.w - panelWidth - MARGIN));
    const y = clamp(rawY, MARGIN, Math.max(MARGIN, viewport.h - panelHeight - MARGIN));

    return {
      x,
      y,
      // Follows the avatar even after clamping, so the panel always looks like
      // it grew out of the character and not out of a fixed corner.
      originX: clamp(cx - x, 0, panelWidth),
      originY: clamp(cy - y, 0, panelHeight),
      side,
      vertical,
    };
  }, [avatarPos, viewport, panelWidth, panelHeight]);

  /**
   * Pointer-driven drag of the anchor. Works from the avatar itself or from the
   * panel header — both move the same anchor, so the assembly travels together.
   *
   * `onTap` fires when the pointer barely moved, which is how the avatar tells
   * a click (toggle the panel) from a drag (reposition it).
   */
  const startDrag = useCallback((e: React.PointerEvent, onTap?: () => void) => {
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture?.(e.pointerId);

    const startX = e.clientX;
    const startY = e.clientY;
    // Where in the avatar the pointer landed, so it does not jump to the
    // cursor on the first move.
    const offsetX = e.clientX - avatarPos.x;
    const offsetY = e.clientY - avatarPos.y;
    let travelled = 0;

    const handleMove = (ev: PointerEvent) => {
      travelled = Math.max(travelled, Math.hypot(ev.clientX - startX, ev.clientY - startY));
      if (travelled <= TAP_SLOP) return; // still could be a click; don't jitter

      setIsDragging(true);
      // Measured here rather than read from `viewport`: this handler outlives
      // the render that made it, and the window can be resized mid-drag.
      const maxX = Math.max(0, window.innerWidth - AVATAR_SIZE);
      const maxY = Math.max(0, window.innerHeight - AVATAR_SIZE);
      setAvatarPos({
        x: clamp(ev.clientX - offsetX, 0, maxX),
        y: clamp(ev.clientY - offsetY, 0, maxY),
      });
    };

    const handleEnd = (ev: PointerEvent) => {
      el.releasePointerCapture?.(ev.pointerId);
      el.removeEventListener("pointermove", handleMove);
      el.removeEventListener("pointerup", handleEnd);
      el.removeEventListener("pointercancel", handleEnd);
      setIsDragging(false);
      if (travelled <= TAP_SLOP) onTap?.();
    };

    el.addEventListener("pointermove", handleMove);
    el.addEventListener("pointerup", handleEnd);
    el.addEventListener("pointercancel", handleEnd);
    /*
     * Depends on the anchor's position, instead of mirroring it into a ref that
     * was written during render.
     *
     * That write is what `react-hooks/refs` flagged, and the rule is right: a
     * render can be discarded before it commits, so a ref assigned in the render
     * body can end up holding a position the user never saw. Taking the value as
     * a dependency gets the committed one, and the identity churn costs nothing —
     * every drag frame re-renders anyway, since `avatarPos` is what moves the
     * avatar.
     */
  }, [avatarPos.x, avatarPos.y]);

  return { avatarPos, isDragging, startDrag, placement, ready: viewport.w > 0 };
}
