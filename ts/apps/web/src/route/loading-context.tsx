export function LoadingContext({ name, says }: { name: string; says: string }) {
  return (
    <section
      data-startup=""
      aria-label={`${name} loading`}
      data-working={name}
      aria-busy
      className="relative flex min-h-dvh flex-col items-center justify-center gap-4 overflow-auto p-6 text-center"
    >
      <div data-startup-diagnostic="" className="contents" />
      <p role="status">{says}</p>
    </section>
  );
}
