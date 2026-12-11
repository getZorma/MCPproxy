import { buttonVariants, inputVariants } from '@heroui/styles';
import { Search } from 'lucide-react';
import Link from 'next/link';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';
import { cn } from '../ui/cn';

export type FilterDef =
  | { kind: 'search'; name: string; label: string; placeholder?: string }
  | {
      kind: 'select';
      name: string;
      label: string;
      /** First option, value `""`, meaning "no filter". Defaults to "All". */
      anyLabel?: string;
      options: { value: string; label: string }[];
    };

export interface FilterBarProps {
  filters: FilterDef[];
  pathname: string;
  searchParams: SearchParams;
  clearHref: string;
  canClear: boolean;
}

/**
 * A plain GET form: submitting navigates to `pathname?name=value…` and, because `cursor` is not
 * a field, always returns to the first page. Works without client JavaScript.
 */
export function FilterBar({
  filters,
  pathname,
  searchParams,
  clearHref,
  canClear,
}: FilterBarProps) {
  const names = new Set([...filters.map((f) => f.name), 'cursor']);
  // Parameters owned by the page (sorting, page size …) survive a filter change.
  const carried = Object.entries(searchParams).filter(
    ([name, value]) => !names.has(name) && typeof value === 'string' && value !== '',
  );
  const field = cn(inputVariants({}), 'h-9 w-full py-0');

  return (
    <form
      action={pathname}
      method="get"
      role="search"
      aria-label="Filters"
      className="flex flex-wrap items-end gap-3"
    >
      {carried.map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value as string} />
      ))}
      {filters.map((filter) => {
        const id = `filter-${filter.name}`;
        const current = firstParam(searchParams, filter.name) ?? '';
        return (
          <div
            key={filter.name}
            className={cn(
              'flex flex-col gap-1',
              filter.kind === 'search' ? 'min-w-48 flex-1 sm:max-w-sm' : 'min-w-36',
            )}
          >
            <label htmlFor={id} className="text-xs font-medium text-muted">
              {filter.label}
            </label>
            {filter.kind === 'search' ? (
              <input
                id={id}
                name={filter.name}
                type="search"
                defaultValue={current}
                placeholder={filter.placeholder}
                autoComplete="off"
                className={field}
              />
            ) : (
              <select id={id} name={filter.name} defaultValue={current} className={field}>
                <option value="">{filter.anyLabel ?? 'All'}</option>
                {filter.options.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        );
      })}
      <div className="flex items-center gap-2">
        <button type="submit" className={buttonVariants({ variant: 'secondary', size: 'md' })}>
          <Search className="size-4" aria-hidden />
          Apply
        </button>
        {canClear ? (
          <Link href={clearHref} className={buttonVariants({ variant: 'ghost', size: 'md' })}>
            Clear
          </Link>
        ) : null}
      </div>
    </form>
  );
}
