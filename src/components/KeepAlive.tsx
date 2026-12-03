import React, { useRef } from 'react';

interface KeepAliveProps {
  /** Whether this page is the one currently shown. */
  active: boolean;
  children?: React.ReactNode;
  /** Class for the wrapper while it is shown. */
  className?: string;
}

/**
 * Mounts its children the first time it becomes active, then keeps them mounted (hidden) when it is not.
 * Unmounting a page cancels whatever it is doing: a streaming answer is aborted, the half-typed message
 * and attachments are lost. Keeping it mounted lets the work continue while the user looks at other pages.
 */
export const KeepAlive: React.FC<KeepAliveProps> = ({ active, children, className = 'h-full' }) => {
  const mounted = useRef(active);
  if (active) mounted.current = true;
  if (!mounted.current) return null;
  return (
    <div className={active ? className : 'hidden'} data-keep-alive={active ? 'active' : 'hidden'}>
      {children}
    </div>
  );
};
