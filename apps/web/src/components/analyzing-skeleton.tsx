'use client';

export function AnalyzingSkeleton() {
  return (
    <section
      aria-label="Analyzing link"
      className="animate-fade-up rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <span role="status" aria-live="polite" className="sr-only">
        Analyzing link…
      </span>
      <div className="flex gap-4" aria-hidden="true">
        <div className="shimmer size-20 shrink-0 rounded-xl bg-[var(--color-sunken)] sm:size-24" />
        <div className="flex flex-1 flex-col justify-center gap-2.5">
          <div className="shimmer h-3.5 w-3/4 rounded bg-[var(--color-sunken)]" />
          <div className="shimmer h-3 w-1/2 rounded bg-[var(--color-sunken)]" />
          <div className="shimmer h-3 w-1/4 rounded bg-[var(--color-sunken)]" />
        </div>
      </div>
    </section>
  );
}
