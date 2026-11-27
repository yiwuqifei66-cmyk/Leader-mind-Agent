import { useEffect, useMemo, useState } from "react";

const motionPreference = "(prefers-reduced-motion: reduce)";
const maximumBacklog = 12;
const millisecondsPerCharacter = 7;

export function useStreamingText(runId: string | undefined, text: string, restoredCharacters: number) {
  const characters = useMemo(() => Array.from(text), [text]);
  const [cursor, setCursor] = useState({ id: runId, count: 0 });
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia?.(motionPreference).matches ?? false,
  );

  useEffect(() => {
    const media = window.matchMedia?.(motionPreference);
    if (!media) return;
    const update = () => setReducedMotion(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const available = characters.length;
  const position = cursor.id === runId ? cursor.count : 0;
  const minimum = Math.max(restoredCharacters, available - maximumBacklog);
  const visible = reducedMotion ? available : Math.min(available, Math.max(position, minimum));

  useEffect(() => {
    if (!runId || !available) return;
    if (visible === available) {
      if (position < visible) setCursor({ id: runId, count: visible });
      return;
    }

    const timeout = window.setTimeout(() => {
      setCursor({ id: runId, count: visible + 1 });
    }, millisecondsPerCharacter);
    return () => window.clearTimeout(timeout);
  }, [runId, available, visible, position]);

  return characters.slice(0, visible).join("");
}
