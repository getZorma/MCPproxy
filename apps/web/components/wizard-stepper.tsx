import { Check } from 'lucide-react';
import { cn } from './ui/cn';

export interface WizardStep {
  id: string;
  label: string;
}

/** Steps of the create-server flow. */
export const CREATE_SERVER_STEPS: WizardStep[] = [
  { id: 'connector', label: 'Connector' },
  { id: 'configure', label: 'Configure' },
  { id: 'test', label: 'Test' },
  { id: 'done', label: 'Done' },
];

export interface WizardStepperProps {
  steps?: WizardStep[];
  /** Id of the step being worked on. Earlier steps show as complete. */
  current: string;
  className?: string;
}

/** Progress indicator for multi-step flows. Purely presentational. */
export function WizardStepper({
  steps = CREATE_SERVER_STEPS,
  current,
  className,
}: WizardStepperProps) {
  const currentIndex = Math.max(
    0,
    steps.findIndex((s) => s.id === current),
  );
  return (
    <nav aria-label="Progress" className={className}>
      <ol className="flex items-center gap-2">
        {steps.map((step, index) => {
          const state =
            index < currentIndex ? 'complete' : index === currentIndex ? 'current' : 'upcoming';
          return (
            <li
              key={step.id}
              aria-current={state === 'current' ? 'step' : undefined}
              className={cn('flex items-center gap-2', index < steps.length - 1 && 'flex-1')}
            >
              <span
                className={cn(
                  'flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
                  state === 'complete' && 'bg-success text-success-foreground',
                  state === 'current' && 'bg-accent text-accent-foreground',
                  state === 'upcoming' && 'border border-border text-muted',
                )}
              >
                {state === 'complete' ? <Check className="size-3.5" aria-hidden /> : index + 1}
              </span>
              <span
                className={cn(
                  'text-sm whitespace-nowrap',
                  state === 'current' ? 'font-medium text-foreground' : 'text-muted',
                  state !== 'current' && 'hidden sm:inline',
                )}
              >
                {step.label}
                <span className="sr-only">
                  {state === 'complete'
                    ? ' (completed)'
                    : state === 'current'
                      ? ' (current step)'
                      : ''}
                </span>
              </span>
              {index < steps.length - 1 ? (
                <span
                  aria-hidden
                  className={cn('h-px flex-1', state === 'complete' ? 'bg-success' : 'bg-border')}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
