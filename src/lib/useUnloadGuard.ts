import { useEffect } from 'react';

/**
 * While `active`, asks the browser to confirm before the tab is reloaded or closed. (The wording of the
 * prompt is the browser's own; only the confirmation can be requested.)
 */
export function useUnloadGuard(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [active]);
}
