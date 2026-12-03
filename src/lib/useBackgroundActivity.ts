import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Tracks work that continues while the user is on another page. `busy` is true while it runs; `ready`
 * becomes true when it finishes while the user is elsewhere (so a badge can say "come back, it's done")
 * and clears as soon as they return. Finishing while the user is looking at the page sets nothing.
 */
export function useBackgroundActivity(onPage: boolean) {
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  const wasBusy = useRef(false);

  const report = useCallback((working: boolean) => {
    const was = wasBusy.current;
    wasBusy.current = working;
    setBusy(working);
    if (was && !working && !onPageRef.current) setReady(true);
  }, []);

  useEffect(() => {
    if (onPage) setReady(false);
  }, [onPage]);

  return { busy, ready, report };
}
