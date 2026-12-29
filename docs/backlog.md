# Backlog — post-MVP tasks & technical debt

Pending work that is not part of the current milestone. Items move into
`progress.md` as milestones when scoped. Anything here is fair game to pick up
once the MVP loop is complete.

## How to use

- One line per item, prefixed with status: `[ ]` open, `[x]` done.
- Link the item to a milestone when it becomes one.
- Add anything discovered during work that we chose not to fix now.

---

## Open

- [ ] **Automated tests M12–M16** — estos módulos se verificaron solo con `pnpm typecheck`
      + smoke manual. Falta: unit tests de repos/lógica, tests de integración API y
      Playwright e2e de los flujos clave (encuentro clínico, timeline, citas, descarga PDF,
      acceso a auditoría). Exigido por la regla de completitud de módulo.
- [x] **M14 reminders** — agregado `POST /appointments/:id/remind` (stub email +
      audit `appointment.remind`, protegido con `APPOINTMENT_WRITE`, org-scoped).
- [ ] **M14 visit-to-consultation link** — crear consulta desde una cita; no implementado.
- [x] **M15 prescription export** — agregado
      `POST /consultations/:id/prescriptions/export/pdf` (genera PDF de receta,
      persiste fila en `document_exports` y escribe audit `document.export`).
- [x] **M15 persistir `document_exports`** — `POST /consultations/:id/export/pdf`
      ahora inserta la fila en `document_exports` y expone `GET /document-exports`
      (org-scoped, protegido con `CONSULTATION_READ`).
- [x] **Audit login / failed-login / logout** — `/api/auth/*` en `apps/api/src/index.ts`
      escribe `auth.login` y `auth.logout` en `audit_logs` (best-effort) y registra
      `AUTH_FAILED_LOGIN` sanitizado (sin email/password) cuando falla el sign-in.
- [x] **Admin endpoint for role changes** — added `GET /users` and
      `PATCH /users/:id/role` (org-scoped, protected by `USER_MANAGE`, blocks
      non-`superadmin` escalation, audited as `user.role_change`). UI pending.
- [x] **Lint failing for `@canica/api` and `@canica/config`** — resolved with
      `--no-error-on-unmatched-pattern` in both `package.json` lint scripts
      (root `eslint.config.mjs` intentionally ignores `**/*.ts`, validated by `tsc`).
- [ ] **M7 GraphQL unpark** — duplicate `graphql@16/17` module issue; see
      `docs/how-to/graphql-known-issue.md`. Resuming GraphQL is tracked with M7.
- [ ] **Remove `ORG_ID` dev fallback** — `.env` still has `ORG_ID`; the API no
      longer reads it (session actor is authoritative). Clean up env + docs.
- [ ] **Audit tests for cross-org access** — org-scoping is verified manually and
      by repo shape; add automated cross-org denial tests once a DB test harness
      exists (currently unit tests mock the DB).
- [ ] **MFA / SSO / passwordless** — future per `security-hipaa.md`; Better Auth
      plugins exist. Revisit after MVP.
- [ ] **`getPermissionsForRole` cache** — per-request memoized in middleware but
      not global; fine for now, revisit if authz becomes a hot path.

## Done

- [x] **M12 consultations/diagnoses/prescriptions** — repos + endpoints + UI (PRs #6/#8/#9).
- [x] **M13 medical record timeline** — repo + endpoint + UI (PR #10).
- [x] **M14 appointments CRUD** — repo + endpoints + UI (PR #11).
- [x] **M15 consultation PDF export** — endpoint + audit + UI button (PR #12).
- [x] **M16 audit log query + UI** — listAuditLogs + GET /audit + página (PR #13).

---

## Milestone linkage

- Audit login events → M16 (audit log UI) when that milestone starts.
- Role management endpoint → likely a Phase 1 admin slice; candidate for M11+.
- Automated tests M12–M16 → prerequisite to mark those modules fully `verified`.

---

## Post-audit 2026-08-10 gaps (UI/UX Refresh)

> Fuente: `docs/audits/2026-08-10-ui-ux/260810_CANICA_UI_UX_AUDIT_AND_ACTION_PLAN.md`  
> Tracker: `docs/ui-ux-refresh-progress.md`

### Phase 8 — Patient documents (done)

- [x] **Storage contract decision** — Supabase Storage (same project as DB).
- [x] **Attachment API endpoints** — upload, list, signed URL, delete in `apps/api`.
- [x] **Attachment repository** — org-scoped CRUD in `packages/db`.
- [x] **Audit events** — `attachment.upload`, `attachment.read`, `attachment.delete`.
- [x] **Documents UI** — `apps/web/app/(dashboard)/patients/[id]/documents/page.tsx` (PR #29).
- [x] **Spec changes** — `.specs/domain-model.md`, `.specs/security-hipaa.md`, `.specs/architecture.md`.
- [x] **E2E tests** — flow de documentos (PR #30).

### Phase 9 — Responsive + accessibility (in progress)

- [ ] **Keyboard-only navigation audit** — test all core journeys sin mouse.
- [ ] **Mobile/tablet breakpoints** — verificar 320, 390, 768, 1024, 1440px.
- [ ] **Audit table responsive** — transform a cards/rows en mobile.
- [ ] **Dialog focus trap** — verificar escape, return focus en todos los diálogos.
- [ ] **axe-core o equivalente** — integrar accessibility scanner en e2e si está aprobado en tech-stack.

### Phase 10 — Visual polish (planned)

- [ ] **Visual regression snapshots** — capturar light/dark por pantalla (login, dashboard, patients, chart, timeline, consultation, appointments, audit, settings).
- [ ] **Drift check** — no raw `text-2xl` sueltos, no colores hardcoded, radius consistente.
- [ ] **Animation audit** — confirmar no-overuse, `prefers-reduced-motion` correcto.
- [ ] **Definition of Done** — revisar 22 casillas del plan y reportar cuáles quedan fuera de scope.

### Residual from audit P0–P2

- [ ] **Dashboard role-based coverage** — endpoint summary existe (commit `3afcbe0`) pero cobertura real por rol (médico/admin/recepcionista) no validada contra `security-hipaa.md`.
- [ ] **N+1 patient lookups** — consultas y appointments hacen fetch individual por paciente. Necesita batch o response shaping.
- [ ] **Breadcrumbs** — no implementados en deep routes (patient chart, consultation detail, appointment detail).

---

## Historical — design-system-driven frontend rebuild (pre-audit, 2026-08-08)

> Este trabajo fue supersedido por el audit UI/UX de 2026-08-10. Las fases 1–7 del refresh
> incorporan y extienden lo que se hizo aquí. Se mantiene como referencia histórica.

### Completed (pre-audit)

- Fase 1: tokens + dark mode → absorbed into Phase 1 del refresh
- Fase 2: sidebar collapse + topbar → absorbed into Phase 4
- Fase 3: shared `packages/ui` components → absorbed into Phase 3
- Fase 4: pages (pacientes, consultas, timeline, citas, auditoría) → absorbed into Phase 5–6
- PHI-safe titles (`useSafePageTitle`) → absorbed into Phase 2
- Session timeout (5min + visibilitychange) → absorbed into Phase 2
- Motion tokens (motion-card, motion-page, motion-dialog) → absorbed into Phase 1
- Sidebar width tokens (72px/260px) → absorbed into Phase 4
- Topbar role Badge + `getRoleLabel()` → absorbed into Phase 4
- `packages/ui` → `apps/web` migration (18 files) → absorbed into Phase 3

### Still open from pre-audit

- [ ] **Avatar blur** — patient detail uses icon placeholder; defer until upload feature lands (Phase 8).

