import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@/components/PageHeader";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { ShieldCheck } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { formatDistanceToNow } from "date-fns";
import { useAuth } from "@/lib/auth-context";
import { useMemo, useState } from "react";
import { readableAudit, type AuditEntry, type AuditRefs } from "@/lib/audit-text";
import { DEFAULT_CAPABILITIES } from "@/lib/capability-definitions";
import { ROLE_GROUP_LABELS, type RoleGroup } from "@/lib/role-groups";
import { Pagination, usePagination } from "@/components/Pagination";

export const Route = createFileRoute("/_app/audit")({
  component: AuditPage,
});

function AuditPage() {
  const { canViewAudit } = useAuth();
  if (!canViewAudit) {
    return (
      <div className="py-20 text-center text-sm text-muted-foreground">
        You do not have permission to view the audit log.
      </div>
    );
  }
  return <AuditContent />;
}

function AuditContent() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [technical, setTechnical] = useState(false);
  const { roleLabel } = useAuth();

  const { data, isLoading } = useQuery({
    queryKey: ["audit"],
    queryFn: () => api.get<{ logs: AuditEntry[]; refs: AuditRefs }>("/audit-logs"),
  });
  const entries = useMemo(
    () =>
      readableAudit(data?.logs ?? [], data?.refs ?? {}, {
        role: roleLabel,
        permission: (key) => DEFAULT_CAPABILITIES.find((c) => c.key === key)?.label ?? key,
        group: (key) => ROLE_GROUP_LABELS[key as RoleGroup],
      }),
    [data, roleLabel],
  );
  const logs = technical ? entries : entries.filter((e) => !e.technical);

  const { pageItems, totalPages } = usePagination(logs, pageSize, page);

  return (
    <div>
      <PageHeader
        title="Audit Log"
        subtitle="Who did what, and when. Entries cannot be edited or deleted."
        actions={
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={technical}
              onChange={(e) => {
                setTechnical(e.target.checked);
                setPage(1);
              }}
            />
            Show technical details
          </label>
        }
      />

      {isLoading ? (
        <p className="text-sm text-muted-foreground py-12 text-center">Loading…</p>
      ) : logs.length === 0 ? (
        <EmptyState
          icon={<ShieldCheck className="h-6 w-6" />}
          title="No activity yet"
          description="Actions like adding nurses, approving leave or modifying wards will appear here."
        />
      ) : (
        <div className="bg-card border rounded-xl shadow-soft p-2">
          <div className="divide-y">
            {pageItems.map((e) => (
              <div key={e.id} className="flex items-start gap-4 p-4">
                <div className="h-9 w-9 rounded-lg bg-primary/10 text-primary grid place-items-center shrink-0">
                  <ShieldCheck className="h-4 w-4" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm">
                    <span className="font-semibold">{e.who}</span>
                    {e.role && <span className="text-muted-foreground"> · {e.role}</span>}
                  </p>
                  <p className="text-sm">{e.title}</p>
                  {e.detail && (
                    <p className="text-sm text-muted-foreground break-words">{e.detail}</p>
                  )}
                  {technical && (
                    <p className="mt-1 text-xs text-muted-foreground/80 break-all">
                      Recorded as: {e.original}
                    </p>
                  )}
                </div>
                <div className="text-right text-xs text-muted-foreground tabular-nums shrink-0">
                  <div>{formatDistanceToNow(new Date(e.created_at), { addSuffix: true })}</div>
                  <div>
                    {new Date(e.created_at).toLocaleString("en-GB", {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </div>
                </div>
              </div>
            ))}
          </div>
          <Pagination
            page={page}
            totalPages={totalPages}
            pageSize={pageSize}
            totalItems={logs.length}
            onPage={setPage}
            onPageSize={(s) => {
              setPageSize(s);
              setPage(1);
            }}
          />
        </div>
      )}
    </div>
  );
}
