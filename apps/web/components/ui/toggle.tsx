import { cn } from './cn';

export interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Accessible name; the toggle has no visible text of its own. */
  label: string;
  disabled?: boolean;
  className?: string;
}

/**
 * A switch built on a native checkbox. Unlike the HeroUI switch, its hidden input is hidden with
 * classes, so it also looks right in server-rendered HTML under the CSP (`style-src-attr 'none'`).
 */
export function Toggle({ checked, onChange, label, disabled, className }: ToggleProps) {
  return (
    <label
      className={cn(
        'relative inline-flex shrink-0 items-center',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
        className,
      )}
    >
      <input
        type="checkbox"
        role="switch"
        className="peer absolute inset-0 z-10 size-full cursor-[inherit] opacity-0"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span
        aria-hidden
        className={cn(
          'h-5 w-9 rounded-full bg-default transition-colors motion-reduce:transition-none',
          'peer-checked:bg-accent peer-focus-visible:ring-2 peer-focus-visible:ring-focus',
          'peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background',
          'after:absolute after:top-0.5 after:left-0.5 after:size-4 after:rounded-full after:bg-white',
          'after:shadow-sm after:transition-transform motion-reduce:after:transition-none',
          'peer-checked:after:translate-x-4',
        )}
      />
    </label>
  );
}
