import Link from "next/link";

export const pageSize = 20;
export const lastPage = 10000;

export function pageNumber(value: unknown) {
  return typeof value === "string" && /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= lastPage ? Number(value) : 1;
}

export function option(value: unknown, labels: Record<string, string>, fallback = "any") {
  return typeof value === "string" && Object.hasOwn(labels, value) ? value : fallback;
}

export function consoleHref(path: string, filters: Record<string, string>, page = 1) {
  return path + "?" + new URLSearchParams({ ...filters, page: String(page) });
}

export function FilterSelect({ label, name, selected, labels }: {
  label: string; name: string; selected: string; labels: Record<string, string>;
}) {
  const id = "filter-" + name;
  return <div className="grid min-w-0 gap-1 text-sm font-medium">
    <label htmlFor={id}>{label}</label>
    <select id={id} name={name} defaultValue={selected} className="min-h-11 rounded-lg border border-line bg-white px-3">
      {Object.entries(labels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
    </select>
  </div>;
}

export function ConsolePager({ path, filters, page, more }: {
  path: string; filters: Record<string, string>; page: number; more: boolean;
}) {
  if (page === 1 && !more) return null;
  return <nav aria-label="Pagination" className="mt-5 flex flex-wrap items-center gap-4 text-sm">
    {page > 1 && <Link prefetch={false} className="text-pine underline" href={consoleHref(path, filters, page - 1)}>Previous page</Link>}
    <span>Page {page}</span>
    {page < lastPage && more &&
      <Link prefetch={false} className="text-pine underline" href={consoleHref(path, filters, page + 1)}>Next page</Link>}
  </nav>;
}
