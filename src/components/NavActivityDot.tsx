import React from 'react';

/** A small dot on a navigation item: pulsing while Gemma works in the background, solid when it finished. */
export const NavActivityDot: React.FC<{ state: 'working' | 'ready' }> = ({ state }) =>
  state === 'working' ? (
    <span className="relative inline-flex h-2 w-2" data-testid="nav-activity" data-state="working">
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-teal-400 opacity-75 motion-reduce:animate-none" aria-hidden="true" />
      <span className="relative inline-flex h-2 w-2 rounded-full bg-teal-500" aria-hidden="true" />
      <span className="sr-only">Gemma is working in the background</span>
    </span>
  ) : (
    <span className="relative inline-flex h-2 w-2" data-testid="nav-activity" data-state="ready">
      <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
      <span className="sr-only">Gemma finished answering</span>
    </span>
  );
