import React from 'react';
import { Check, Loader2 } from 'lucide-react';

/**
 * Where a request is in its life. A local model can spend minutes before the first word appears, and
 * the reasons differ (reading project files, loading the model, thinking), so each gets its own label.
 */
export type GenerationPhase = 'reading' | 'condensing' | 'loading' | 'thinking' | 'writing';

const STEPS: Array<{ label: string; phases: GenerationPhase[] }> = [
  { label: 'Prepare', phases: ['reading', 'condensing'] },
  { label: 'Load model', phases: ['loading'] },
  { label: 'Think', phases: ['thinking'] },
  { label: 'Write', phases: ['writing'] },
];

export function phaseLabel(phase: GenerationPhase, reasoning = true): string {
  switch (phase) {
    case 'reading':
      return 'Reading your project files';
    case 'condensing':
      return 'Condensing earlier turns to fit the context window';
    case 'loading':
      return 'Loading the model into memory';
    case 'thinking':
      return reasoning ? 'Thinking it through' : 'Preparing the answer';
    case 'writing':
      return 'Writing the answer';
  }
}

function phaseHint(phase: GenerationPhase): string | null {
  if (phase === 'loading') return 'The first request after the model has been idle can take a minute.';
  if (phase === 'thinking') return 'Local models can be slow on a CPU. The answer streams in as soon as it is ready.';
  return null;
}

export const BACKGROUND_NOTE =
  'You can switch to other pages while this runs; it keeps going in the background. Reloading or closing this browser tab stops it.';

interface GenerationProgressProps {
  phase: GenerationPhase;
  /** Seconds since the request started. */
  seconds: number;
  /** false when reasoning is switched off, so "Thinking" reads "Preparing". */
  reasoning?: boolean;
  /**
   * full: label, sweep bar, step tracker and notes (inside the reply bubble while nothing has streamed yet).
   * compact: one line under text that is already streaming.
   * bar: only a thin sweep across the top edge of the page (decorative; the label lives elsewhere).
   */
  variant?: 'full' | 'compact' | 'bar';
}

const Sweep: React.FC<{ className?: string }> = ({ className = '' }) => (
  <div className={`overflow-hidden rounded-full bg-teal-500/15 ${className}`} aria-hidden="true">
    <div className="gv-indeterminate-bar h-full w-[30%] rounded-full bg-gradient-to-r from-teal-400 to-teal-600" />
  </div>
);

export const GenerationProgress: React.FC<GenerationProgressProps> = ({ phase, seconds, reasoning = true, variant = 'full' }) => {
  if (variant === 'bar') {
    return (
      <div className="pointer-events-none absolute inset-x-0 top-0 z-30" data-testid="generation-bar" data-phase={phase}>
        <Sweep className="h-0.5" />
      </div>
    );
  }

  const label = phaseLabel(phase, reasoning);
  const spinner = (
    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-teal-600 motion-reduce:animate-none dark:text-teal-400" aria-hidden="true" />
  );

  if (variant === 'compact') {
    return (
      <div className="mt-2 space-y-1.5 text-[11px] text-slate-500 dark:text-slate-400" data-testid="generation-progress" data-phase={phase}>
        <div className="flex items-center gap-1.5">
          {spinner}
          <span role="status">{label}…</span>
          <span className="ml-auto tabular-nums" aria-hidden="true">
            {seconds}s
          </span>
        </div>
        <Sweep className="h-1" />
      </div>
    );
  }

  const current = STEPS.findIndex((s) => s.phases.includes(phase));
  const hint = phaseHint(phase);
  return (
    <div
      className="space-y-2.5 rounded-xl border border-teal-600/20 bg-teal-500/5 p-3 font-sans text-xs text-slate-700 dark:text-slate-300"
      data-testid="generation-progress"
      data-phase={phase}
    >
      <div className="flex items-center gap-2">
        {spinner}
        <span role="status" className="font-medium text-slate-900 dark:text-slate-100">
          {label}…
        </span>
        <span className="ml-auto tabular-nums text-slate-500 dark:text-slate-400" aria-hidden="true">
          {seconds}s
        </span>
      </div>
      <Sweep className="h-1.5" />
      <ol className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]" aria-label="Progress">
        {STEPS.map((step, i) => {
          const state = i < current ? 'done' : i === current ? 'active' : 'pending';
          return (
            <li
              key={step.label}
              data-step-state={state}
              aria-current={state === 'active' ? 'step' : undefined}
              className={`flex items-center gap-1 ${
                state === 'active'
                  ? 'font-medium text-teal-700 dark:text-teal-300'
                  : state === 'done'
                  ? 'text-slate-500 dark:text-slate-400'
                  : 'text-slate-400 dark:text-slate-600'
              }`}
            >
              {state === 'done' ? (
                <Check className="h-3 w-3" aria-hidden="true" />
              ) : (
                <span
                  className={`h-1.5 w-1.5 rounded-full ${state === 'active' ? 'animate-pulse bg-teal-500 motion-reduce:animate-none' : 'bg-slate-300 dark:bg-slate-700'}`}
                  aria-hidden="true"
                />
              )}
              {step.label}
            </li>
          );
        })}
      </ol>
      {hint && <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">{hint}</p>}
      <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">{BACKGROUND_NOTE}</p>
    </div>
  );
};
