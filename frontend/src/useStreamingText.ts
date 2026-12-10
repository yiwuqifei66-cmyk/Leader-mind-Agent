import { useEffect, useMemo, useRef, useState } from "react";

const motionPreference = "(prefers-reduced-motion: reduce)";

export function streamingCharacterInterval(characterCount: number) {
  return Math.min(25, 5_000 / Math.max(1, characterCount));
}

export function streamingPosition(text: string, position: number, restoredLength: number, immediate: boolean) {
  if (immediate) return text.length;
  const cursor = Math.min(text.length, Math.max(position, restoredLength));
  if (cursor > 0 && /[\uD800-\uDBFF]/.test(text.charAt(cursor - 1))) {
    return (text.codePointAt(cursor - 1) ?? 0) > 0xffff ? cursor + 1 : cursor - 1;
  }
  return cursor;
}

export function advanceStreamingPosition(text: string, position: number, characters: number) {
  let next = position;
  while (characters > 0 && next < text.length) {
    const point = text.codePointAt(next) ?? 0;
    if (point >= 0xd800 && point <= 0xdbff && next === text.length - 1) break;
    next += point > 0xffff ? 2 : 1;
    characters -= 1;
  }
  return next;
}

export function useStreamingText(text: string, restoredLength: number, animate: boolean, streamId: string) {
  const [playback, setPlayback] = useState({ streamId, position: 0, skipped: false });
  const clock = useRef<{ streamId: string; at: number } | null>(null);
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

  const current = playback.streamId === streamId ? playback : undefined;
  const immediate = !animate || reducedMotion || Boolean(current?.skipped);
  const visible = streamingPosition(text, current?.position ?? 0, restoredLength, immediate);
  const interval = useMemo(() => streamingCharacterInterval(Array.from(text).length), [text]);
  const playableEnd = streamingPosition(text, text.length, 0, false);
  const isStreaming = !immediate && visible < playableEnd;

  useEffect(() => {
    if (!isStreaming) {
      clock.current = null;
      if (animate && reducedMotion && !current?.skipped && text) {
        setPlayback({ streamId, position: visible, skipped: true });
      }
      return;
    }

    if (clock.current?.streamId !== streamId) clock.current = { streamId, at: window.performance.now() };
    const timer = clock.current;
    let frame = window.requestAnimationFrame(advance);
    function advance(now: number) {
      const count = Math.floor((now - timer.at) / interval);
      if (count < 1) {
        frame = window.requestAnimationFrame(advance);
        return;
      }
      const next = advanceStreamingPosition(text, visible, count);
      timer.at = next === playableEnd ? now : timer.at + count * interval;
      setPlayback({ streamId, position: next, skipped: false });
    }
    return () => window.cancelAnimationFrame(frame);
  }, [animate, current?.skipped, interval, isStreaming, playableEnd, reducedMotion, streamId, text, visible]);

  return {
    visibleText: text.slice(0, visible),
    isStreaming,
    skipToEnd: () => setPlayback({ streamId, position: text.length, skipped: true }),
  };
}
