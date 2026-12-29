"use client";

import { useEffect, useState } from "react";
import { Badge, Button, Skeleton } from "@canica/ui";
import { Check, RefreshCw, Shield, Users } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { getRoleLabel } from "@/lib/roles";

interface OrgUser {
  id: string;
  name: string;
  email: string;
  role: string;
  emailVerified: boolean;
  createdAt: string;
}

const ALL_ROLES = [
  "doctor",
  "specialist",
  "assistant",
  "receptionist",
  "administrator",
  "clinic-owner",
  "superadmin",
] as const;

function getInitials(name: string, email: string): string {
  const source = name.trim() || email;
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

export function UserRolesSection({
  currentUserId,
  currentUserRole,
}: {
  currentUserId?: string;
  currentUserRole?: string;
}) {
  const [users, setUsers] = useState<OrgUser[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "forbidden" | "error">("loading");
  const [savingId, setSavingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: "ok" | "error"; message: string } | null>(null);

  const loadUsers = async () => {
    setState("loading");
    setFeedback(null);
    try {
      const res = await apiFetch("/users");
      if (res.status === 403 || res.status === 401) {
        setState("forbidden");
        return;
      }
      if (!res.ok) {
        setState("error");
        return;
      }
      const payload = (await res.json()) as { data?: OrgUser[] };
      setUsers(payload.data ?? []);
      setState("ready");
    } catch {
      setState("error");
    }
  };

  useEffect(() => {
    void loadUsers();
  }, []);

  if (state === "forbidden") return null;

  const updateRole = async (userId: string, nextRole: string, previousRole: string) => {
    if (nextRole === previousRole) return;
    setSavingId(userId);
    setFeedback(null);
    setUsers((prev) =>
      prev.map((u) => (u.id === userId ? { ...u, role: nextRole } : u)),
    );

    try {
      const res = await apiFetch(`/users/${userId}/role`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: nextRole }),
      });
      if (!res.ok) {
        setUsers((prev) =>
          prev.map((u) => (u.id === userId ? { ...u, role: previousRole } : u)),
        );
        setFeedback({
          type: "error",
          message:
            res.status === 403
              ? "No tienes permisos para asignar ese rol."
              : "No se pudo actualizar el rol. Intenta nuevamente.",
        });
        return;
      }
      setFeedback({
        type: "ok",
        message: `Rol actualizado a ${getRoleLabel(nextRole)}.`,
      });
    } catch {
      setUsers((prev) =>
        prev.map((u) => (u.id === userId ? { ...u, role: previousRole } : u)),
      );
      setFeedback({
        type: "error",
        message: "Error de red al actualizar el rol.",
      });
    } finally {
      setSavingId(null);
    }
  };

  return (
    <section
      aria-labelledby="org-roles-heading"
      className="rounded-[var(--radius-card)] border border-border bg-surface p-5 shadow-sm sm:p-6"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary-light text-primary">
            <Users className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <h2 id="org-roles-heading" className="text-h3 text-text">
              Roles del equipo
            </h2>
            <p className="text-small text-muted">
              Administra los permisos de acceso de tu organización. Cada cambio queda auditado.
            </p>
          </div>
        </div>
        {state === "ready" && (
          <Button variant="secondary" size="sm" onClick={() => void loadUsers()}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            Actualizar
          </Button>
        )}
      </div>

      {feedback && (
        <div
          role={feedback.type === "error" ? "alert" : "status"}
          aria-live="polite"
          className={`mt-4 flex items-center gap-2 rounded-[var(--radius-button)] border px-3 py-2 text-small ${
            feedback.type === "ok"
              ? "border-success/30 bg-success/10 text-success"
              : "border-danger/30 bg-danger/10 text-danger"
          }`}
        >
          {feedback.type === "ok" ? (
            <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Shield className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      {state === "loading" && (
        <div className="mt-5 space-y-3">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      )}

      {state === "error" && (
        <div className="mt-5 flex flex-col items-start gap-3 rounded-[var(--radius-button)] border border-border bg-secondary-bg/40 p-4">
          <p className="text-small text-muted">
            No se pudo cargar el listado de usuarios de la organización.
          </p>
          <Button variant="secondary" size="sm" onClick={() => void loadUsers()}>
            Reintentar
          </Button>
        </div>
      )}

      {state === "ready" && (
        <ul className="mt-5 divide-y divide-border" aria-label="Usuarios de la organización">
          {users.map((member) => {
            const isSelf = member.id === currentUserId;
            const isSaving = savingId === member.id;
            return (
              <li
                key={member.id}
                className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    aria-hidden="true"
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary-light text-small font-semibold text-primary"
                  >
                    {getInitials(member.name, member.email)}
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-small font-medium text-text">
                        {member.name}
                      </span>
                      {isSelf && <Badge variant="neutral">Tú</Badge>}
                    </div>
                    <p className="truncate text-caption text-muted">{member.email}</p>
                  </div>
                </div>

                <div className="flex items-center gap-2 sm:shrink-0">
                  <label htmlFor={`role-${member.id}`} className="sr-only">
                    Rol de {member.name}
                  </label>
                  <select
                    id={`role-${member.id}`}
                    value={member.role}
                    disabled={isSaving}
                    onChange={(event) =>
                      void updateRole(member.id, event.target.value, member.role)
                    }
                    className="min-h-10 rounded-[var(--radius-input)] border border-border bg-surface px-3 py-2 text-small text-text transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60"
                  >
                    {ALL_ROLES.map((role) => (
                      <option
                        key={role}
                        value={role}
                        disabled={role === "superadmin" && currentUserRole !== "superadmin"}
                      >
                        {getRoleLabel(role)}
                      </option>
                    ))}
                  </select>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
