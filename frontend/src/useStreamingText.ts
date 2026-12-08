import { useEffect, useState } from "react";

const motionPreference = "(prefers-reduced-motion: reduce)";
const maximumBacklog = 12;
const millisecondsPerCharacter = 7;

export function streamingBacklogStart(text: string) {
  let position = text.length;
  for (let count = 0; count < maximumBacklog && position > 0; count += 1) {
    position -= 1;
    if (position > 0 && (text.codePointAt(position - 1) ?? 0) > 0xffff) position -= 1;
  }
  return position;
}

export function useStreamingText(text: string, restoredLength: number, animate: boolean) {
  const [position, setPosition] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(
    () => typeof window === "undefined" || (window.matchMedia?.(motionPreference).matches ?? false),
  );

  useEffect(() => {
    const media = window.matchMedia?.(motionPreference);
    if (!media) return;
    const update = () => setReducedMotion(media.matches);
    media.addEventListener("change", update);
    update();
    return () => media.removeEventListener("change", update);
  }, []);

  const immediate = !animate || reducedMotion;
  let visible = immediate ? text.length : Math.min(text.length, Math.max(position, restoredLength, streamingBacklogStart(text)));
  // A newly appended low surrogate can complete the character at the cursor.
  if (visible > 0 && (text.codePointAt(visible - 1) ?? 0) > 0xffff) visible += 1;

  useEffect(() => {
    if (visible === text.length) {
      if (position !== visible) setPosition(visible);
      return;
    }

    const startedAt = window.performance.now();
    let frame = window.requestAnimationFrame(advance);
    function advance(now: number) {
      let remaining = Math.floor((now - startedAt) / millisecondsPerCharacter);
      if (remaining < 1) {
        frame = window.requestAnimationFrame(advance);
        return;
      }

      let next = visible;
      while (remaining > 0 && next < text.length) {
        next += (text.codePointAt(next) ?? 0) > 0xffff ? 2 : 1;
        remaining -= 1;
      }
      setPosition(next);
    }
    return () => window.cancelAnimationFrame(frame);
  }, [position, text, visible]);

  return text.slice(0, visible);
}
