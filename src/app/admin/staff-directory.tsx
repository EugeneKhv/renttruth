import { loadStaff } from "@/lib/server/staff-console";
import { ConsolePager, FilterSelect, option, pageNumber, pageSize } from "./console-filters";

const path = "/admin/staff";
const roles = { any: "All roles", admin: "Administrator", moderator: "Moderator" };
const statuses = { any: "All statuses", active: "Active", blocked: "Blocked" };
const capabilities = { "residency.verify": "Verify residency", "residency.assign": "Distribute residency cases" };

export default async function StaffDirectory({ sessionId, query }: {
  sessionId: string; query: { role?: unknown; status?: unknown; page?: unknown };
}) {
  const role = option(query.role, roles);
  const status = option(query.status, statuses);
  const page = pageNumber(query.page);
  const rows = await loadStaff(sessionId, role, status, page).catch(() => null);

  return <div className="mt-5 space-y-4">
    <p className="text-sm text-muted">Staff roles, status, authenticator setup and special permissions. Contact the access operator for changes.</p>
    <form action={path} className="flex flex-wrap items-end gap-3">
      <FilterSelect key={role} label="Role" name="role" selected={role} labels={roles} />
      <FilterSelect key={status} label="Account status" name="status" selected={status} labels={statuses} />
      <button className="min-h-11 rounded-lg bg-pine px-4 text-sm font-semibold text-white">Apply filters</button>
    </form>
    {rows === null ? <p role="alert">The staff directory is temporarily unavailable.</p> :
      rows.length === 0 ? <p>No staff match these filters.</p> :
      <ul className="grid gap-3 sm:grid-cols-2">
        {rows.slice(0, pageSize).map(member => <li key={member.email} className="min-w-0 rounded-xl border border-line p-4 text-sm">
          <h2 className="wrap-anywhere font-semibold">{member.email}</h2>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2">
            <dt className="text-muted">Role</dt><dd>{roles[member.role]}</dd>
            <dt className="text-muted">Account status</dt><dd>{statuses[member.status]}</dd>
            <dt className="text-muted">Authenticator</dt><dd>{member.totp ? "Configured" : "Required · not configured"}</dd>
            <dt className="text-muted">Special permissions</dt>
            <dd>{member.permissions.length ? member.permissions.map(capability => capabilities[capability]).join(", ") : "None"}</dd>
          </dl>
        </li>)}
      </ul>}
    {rows && <ConsolePager path={path} filters={{ role, status }} page={page} more={rows.length > pageSize} />}
  </div>;
}
