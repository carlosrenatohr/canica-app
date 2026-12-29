import { Hono } from "hono";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { closeDb, createDb, patients, appointments, consultations, users } from "@canica/db";
import { createAuth, Permission } from "@canica/auth";
import * as patientsRepo from "@canica/db/repos/patients";
import * as consultationsRepo from "@canica/db/repos/consultations";
import * as medicalRecordsRepo from "@canica/db/repos/medical-records";
import * as appointmentsRepo from "@canica/db/repos/appointments";
import * as documentExportsRepo from "@canica/db/repos/document-exports";
import * as attachmentsRepo from "@canica/db/repos/attachments";
import {
  createStorageConfigFromEnv,
  uploadAttachment,
  getSignedUrl,
  deleteAttachment as deleteStorageObject,
} from "@canica/storage";
import { writeAudit, listAuditLogs } from "@canica/db/repos/audit";
import {
  CreatePatientInput,
  UpdatePatientInput,
  CreateConsultationInput,
  FinalizeConsultationInput,
  CreateDiagnosisInput,
  CreatePrescriptionInput,
  CreateAppointmentInput,
  UpdateAppointmentStatusInput,
} from "@canica/validation";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { ApiEnv, requirePermission, sessionMiddleware } from "./auth.middleware";

const baseURL = process.env.API_BASE_URL ?? "http://localhost:3001";
const trustedOrigins = (process.env.TRUSTED_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean)
  .concat([baseURL, "http://localhost:3000", "http://localhost:3001"]);

const app = new Hono<ApiEnv>();

app.use("*", async (c, next) => {
  if (c.req.path === "/health") return next();
  const db = createDb((c.env as Record<string, unknown>).DB as string | undefined);
  const auth = createAuth({ db, baseURL, trustedOrigins });
  c.set("db", db);
  c.set("auth", auth);
  c.set("permissions", undefined);
  try {
    return await next();
  } finally {
    await closeDb(db);
  }
});

app.use("*", async (c, next) => {
  const origin = c.req.header("origin");
  if (c.req.method === "OPTIONS") {
    if (origin && trustedOrigins.includes(origin)) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Access-Control-Allow-Credentials", "true");
      c.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      c.header("Access-Control-Allow-Headers", "Content-Type,Authorization,Cookie");
      c.header("Access-Control-Max-Age", "600");
    }
    return c.body(null, 204);
  }
  await next();
  if (origin && trustedOrigins.includes(origin)) {
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Access-Control-Allow-Credentials", "true");
    c.header("Vary", "Origin");
  }
});

function orgId(c: { var: { actor: { organizationId: string; role: string } } }): string | null {
  return c.var.actor.role === "superadmin" ? null : c.var.actor.organizationId;
}

app.all("/api/auth/*", async (c) => {
  const path = c.req.path;
  const isSignIn = path.endsWith("/sign-in/email") && c.req.method === "POST";
  const isSignOut = path.endsWith("/sign-out") && c.req.method === "POST";
  let preLogoutActor: { userId: string; organizationId: string } | null = null;

  if (isSignOut) {
    try {
      const session = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
      const user = session?.user as { id?: string; organizationId?: string } | undefined;
      if (user?.id && user?.organizationId) {
        preLogoutActor = { userId: user.id, organizationId: user.organizationId };
      }
    } catch {
      // ignore session lookup failure during logout audit
    }
  }

  let response: Response;
  try {
    response = await c.var.auth.handler(c.req.raw);
  } catch (e: any) {
    console.error("AUTH try-1 failed:", e?.message ?? e);
    await new Promise((r) => setTimeout(r, 300));
    try {
      response = await c.var.auth.handler(c.req.raw);
    } catch (e2: any) {
      console.error("AUTH try-2 failed:", e2?.message ?? e2);
      throw e2;
    }
  }

  const ip = c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip");
  const userAgent = c.req.header("user-agent");

  if (isSignIn) {
    if (response.ok) {
      try {
        const cloned = await response.clone().json() as {
          user?: { id?: string; organizationId?: string };
        };
        if (cloned?.user?.id && cloned?.user?.organizationId) {
          await writeAudit(c.var.db, {
            organizationId: cloned.user.organizationId,
            actorId: cloned.user.id,
            action: "auth.login",
            targetEntity: "session",
            targetId: cloned.user.id,
            ip,
            userAgent,
          });
        }
      } catch {
        // ignore audit parse/write error so login succeeds
      }
    } else if (response.status >= 400) {
      console.warn(
        "AUTH_FAILED_LOGIN",
        JSON.stringify({ status: response.status, ip: ip ?? "unknown" })
      );
    }
  } else if (isSignOut && response.ok && preLogoutActor) {
    try {
      await writeAudit(c.var.db, {
        organizationId: preLogoutActor.organizationId,
        actorId: preLogoutActor.userId,
        action: "auth.logout",
        targetEntity: "session",
        targetId: preLogoutActor.userId,
        ip,
        userAgent,
      });
    } catch {
      // ignore audit write error so logout succeeds
    }
  }

  return response;
});

app.get("/health", (c) => c.json({ ok: true, service: "canica-api" }));

app.get("/debug/db", async (c) => {
  try {
    const rows = await c.get("db").execute(sql<{ now: unknown }>`SELECT now() as now`);
    return c.json({ ok: true, now: rows?.[0]?.now });
  } catch (e: any) {
    return c.json({ ok: false, error: e?.message ?? String(e), cause: e?.cause?.message }, 500);
  }
});

app.get("/me", sessionMiddleware(), (c) => {
  const actor = c.get("actor");
  return c.json({ data: actor });
});

app.get("/dashboard/summary", sessionMiddleware(), requirePermission(Permission.PATIENT_READ), async (c) => {
  const db = c.var.db;
  const organizationId = c.var.actor.organizationId;

  const [totalPatientsResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(patients)
    .where(and(eq(patients.organizationId, organizationId), eq(patients.archived, false)));

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfTomorrow = new Date(startOfToday);
  startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);

  const [todayAppointmentsResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(appointments)
    .where(
      and(
        eq(appointments.organizationId, organizationId),
        gte(appointments.startDate, startOfToday),
        lt(appointments.startDate, startOfTomorrow)
      )
    );

  const [pendingConsultationsResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(consultations)
    .where(
      and(
        eq(consultations.organizationId, organizationId),
        eq(consultations.status, "draft")
      )
    );

  return c.json({
    data: {
      totalPatients: totalPatientsResult?.count ?? 0,
      todayAppointments: todayAppointmentsResult?.count ?? 0,
      pendingConsultations: pendingConsultationsResult?.count ?? 0,
    },
  });
});

app.use("/patients/*", sessionMiddleware());

app.get("/patients", requirePermission(Permission.PATIENT_READ), async (c) => {
  const limit = Math.min(Number(c.req.query("limit") ?? 20), 100);
  const offset = Math.max(Number(c.req.query("offset") ?? 0), 0);
  const search = c.req.query("search") ?? undefined;
  const result = await patientsRepo.listPatients(c.var.db, orgId(c), { limit, offset, search });
  return c.json(result);
});

app.get("/patients/:id", requirePermission(Permission.PATIENT_READ), async (c) => {
  const patient = await patientsRepo.getPatient(c.var.db, orgId(c), c.req.param("id"));
  if (!patient) return c.json({ error: "not_found" }, 404);
  return c.json({ data: patient });
});

app.post("/patients", requirePermission(Permission.PATIENT_WRITE), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreatePatientInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
  const patient = await patientsRepo.createPatient(c.var.db, orgId(c)!, parsed.data);
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "patient.create",
    targetEntity: "patient",
    targetId: patient.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.json({ data: patient }, 201);
});

app.patch("/patients/:id", requirePermission(Permission.PATIENT_WRITE), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = UpdatePatientInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
  const patient = await patientsRepo.updatePatient(c.var.db, orgId(c), c.req.param("id"), parsed.data);
  if (!patient) return c.json({ error: "not_found" }, 404);
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "patient.update",
    targetEntity: "patient",
    targetId: patient.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.json({ data: patient });
});

app.delete("/patients/:id", requirePermission(Permission.PATIENT_ARCHIVE), async (c) => {
  await patientsRepo.archivePatient(c.var.db, orgId(c), c.req.param("id"));
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "patient.archive",
    targetEntity: "patient",
    targetId: c.req.param("id"),
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.body(null, 204);
});

app.use("/consultations/*", sessionMiddleware());

app.get("/consultations", requirePermission(Permission.CONSULTATION_READ), async (c) => {
  const patientId = c.req.query("patientId");
  const organizationId = c.var.actor.organizationId;
  const limit = Math.min(Number(c.req.query("limit") ?? 20), 100);
  const offset = Math.max(Number(c.req.query("offset") ?? 0), 0);
  let result;
  if (patientId) {
    result = await consultationsRepo.listConsultations(c.var.db, organizationId, patientId, { limit, offset });
  } else {
    result = await consultationsRepo.listConsultationsByOrg(c.var.db, organizationId, { limit, offset });
  }
  return c.json(result);
});

app.get("/consultations/:id", requirePermission(Permission.CONSULTATION_READ), async (c) => {
  const consultation = await consultationsRepo.getConsultation(
    c.var.db,
    c.var.actor.organizationId,
    c.req.param("id")
  );
  if (!consultation) return c.json({ error: "not_found" }, 404);
  return c.json({ data: consultation });
});

app.post("/consultations", requirePermission(Permission.CONSULTATION_WRITE), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateConsultationInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
  const medicalRecordId = await consultationsRepo.getOrCreateMedicalRecord(
    c.var.db,
    c.var.actor.organizationId,
    parsed.data.patientId
  );
  const consultation = await consultationsRepo.createConsultation(c.var.db, c.var.actor.organizationId, {
    ...parsed.data,
    medicalRecordId,
    physicianId: c.var.actor.userId,
  });
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "consultation.create",
    targetEntity: "consultation",
    targetId: consultation.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.json({ data: consultation }, 201);
});

app.patch("/consultations/:id/finalize", requirePermission(Permission.CONSULTATION_FINALIZE), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = FinalizeConsultationInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
  const consultation = await consultationsRepo.finalizeConsultation(
    c.var.db,
    c.var.actor.organizationId,
    c.req.param("id"),
    parsed.data
  );
  if (!consultation) return c.json({ error: "not_found" }, 404);
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "consultation.finalize",
    targetEntity: "consultation",
    targetId: consultation.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.json({ data: consultation });
});

app.get("/consultations/:id/diagnoses", requirePermission(Permission.DIAGNOSIS_READ), async (c) => {
  const diagnoses = await consultationsRepo.listDiagnoses(
    c.var.db,
    c.var.actor.organizationId,
    c.req.param("id")
  );
  return c.json({ data: diagnoses });
});

app.post("/consultations/:id/diagnoses", requirePermission(Permission.DIAGNOSIS_WRITE), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateDiagnosisInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
  const diagnosis = await consultationsRepo.createDiagnosis(c.var.db, c.var.actor.organizationId, {
    ...parsed.data,
    consultationId: c.req.param("id"),
  });
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "diagnosis.create",
    targetEntity: "diagnosis",
    targetId: diagnosis.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.json({ data: diagnosis }, 201);
});

app.get("/consultations/:id/prescriptions", requirePermission(Permission.PRESCRIPTION_READ), async (c) => {
  const prescriptions = await consultationsRepo.listPrescriptions(
    c.var.db,
    c.var.actor.organizationId,
    c.req.param("id")
  );
  return c.json({ data: prescriptions });
});

app.post("/consultations/:id/prescriptions", requirePermission(Permission.PRESCRIPTION_WRITE), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreatePrescriptionInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
  const prescription = await consultationsRepo.createPrescription(c.var.db, c.var.actor.organizationId, {
    ...parsed.data,
    consultationId: c.req.param("id"),
  });
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "prescription.create",
    targetEntity: "prescription",
    targetId: prescription.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.json({ data: prescription }, 201);
});

app.get("/patients/:id/timeline", requirePermission(Permission.PATIENT_READ), async (c) => {
  const entries = await medicalRecordsRepo.getPatientTimeline(
    c.var.db,
    c.var.actor.organizationId,
    c.req.param("id"),
    {
      fromDate: c.req.query("fromDate") ?? undefined,
      toDate: c.req.query("toDate") ?? undefined,
    }
  );
  return c.json({ data: entries });
});

app.use("/appointments/*", sessionMiddleware());

app.get("/appointments", requirePermission(Permission.APPOINTMENT_READ), async (c) => {
  const limit = Math.min(Number(c.req.query("limit") ?? 20), 100);
  const offset = Math.max(Number(c.req.query("offset") ?? 0), 0);
  const result = await appointmentsRepo.listAppointments(c.var.db, c.var.actor.organizationId, {
    providerId: c.req.query("providerId") ?? undefined,
    fromDate: c.req.query("fromDate") ?? undefined,
    toDate: c.req.query("toDate") ?? undefined,
    status: c.req.query("status") as
      | "scheduled"
      | "confirmed"
      | "checked-in"
      | "completed"
      | "cancelled"
      | "no-show"
      | undefined,
    limit,
    offset,
  });
  return c.json(result);
});

app.get("/appointments/:id", requirePermission(Permission.APPOINTMENT_READ), async (c) => {
  const appointment = await appointmentsRepo.getAppointment(
    c.var.db,
    c.var.actor.organizationId,
    c.req.param("id")
  );
  if (!appointment) return c.json({ error: "not_found" }, 404);
  return c.json({ data: appointment });
});

app.post("/appointments", requirePermission(Permission.APPOINTMENT_WRITE), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = CreateAppointmentInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
  const appointment = await appointmentsRepo.createAppointment(
    c.var.db,
    c.var.actor.organizationId,
    { ...parsed.data, providerId: c.var.actor.userId }
  );
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "appointment.create",
    targetEntity: "appointment",
    targetId: appointment.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.json({ data: appointment }, 201);
});

app.patch("/appointments/:id/status", requirePermission(Permission.APPOINTMENT_WRITE), async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = UpdateAppointmentStatusInput.safeParse(body);
  if (!parsed.success) return c.json({ error: "validation_failed", details: parsed.error.flatten() }, 400);
  const appointment = await appointmentsRepo.updateAppointmentStatus(
    c.var.db,
    c.var.actor.organizationId,
    c.req.param("id"),
    parsed.data
  );
  if (!appointment) return c.json({ error: "not_found" }, 404);
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "appointment.status_change",
    targetEntity: "appointment",
    targetId: appointment.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });
  return c.json({ data: appointment });
});

app.post("/consultations/:id/export/pdf", requirePermission(Permission.CONSULTATION_READ), async (c) => {
  const consultation = await consultationsRepo.getConsultation(
    c.var.db,
    c.var.actor.organizationId,
    c.req.param("id")
  );
  if (!consultation) return c.json({ error: "not_found" }, 404);

  const [patient] = await c.var.db
    .select()
    .from(patients)
    .where(eq(patients.id, consultation.patientId));

  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  page.setFont(font);
  const patientName = patient ? `${patient.firstName} ${patient.lastName}` : "Paciente";
  const dateStr = new Date(consultation.startedAt).toLocaleDateString("es-ES");

  page.setFont(boldFont);
  page.drawText(`Resumen de Consulta — ${patientName}`, { x: 50, y: 800 });
  page.setFont(font);
  page.drawText(`Fecha: ${dateStr}`, { x: 50, y: 775 });
  page.drawText(`Estado: ${consultation.status}`, { x: 50, y: 750 });
  page.drawText(`Médico ID: ${consultation.physicianId}`, { x: 50, y: 725 });

  let yPosition = 675;
  const lineHeight = 70;

  const sections = [
    { label: "Queja principal", content: consultation.chiefComplaint || "—" },
    { label: "Historia", content: consultation.history || "—" },
    { label: "Examen", content: consultation.exam || "—" },
    { label: "Evaluación", content: consultation.assessment || "—" },
    { label: "Plan", content: consultation.plan || "—" },
  ];

  page.setFont(boldFont);
  for (const section of sections) {
    page.drawText(section.label, { x: 50, y: yPosition });
    page.setFont(font);
    const textLines = page.drawText(section.content, {
      x: 50,
      y: yPosition - 20,
      lineHeight: 12,
      maxWidth: 500,
    });
    yPosition -= lineHeight;
    page.setFont(boldFont);
  }

  const pdfBytes = await pdfDoc.save();
  const exportRow = await documentExportsRepo.createDocumentExport(
    c.var.db,
    c.var.actor.organizationId,
    {
      type: "consultation_summary",
      sourceEntity: "consultation",
      sourceId: consultation.id,
      generatedBy: c.var.actor.userId,
      path: `inline://consulta-${consultation.id}.pdf`,
      sizeBytes: pdfBytes.length,
    }
  );
  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "document.export",
    targetEntity: "document_export",
    targetId: exportRow?.id ?? consultation.id,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });

  return new Response(Buffer.from(pdfBytes), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="consulta-${consultation.id}.pdf"`,
    },
  });
});

app.get("/document-exports", requirePermission(Permission.CONSULTATION_READ), async (c) => {
  const exportsList = await documentExportsRepo.listDocumentExports(
    c.var.db,
    c.var.actor.organizationId
  );
  return c.json({ data: exportsList });
});

app.post(
  "/consultations/:id/prescriptions/export/pdf",
  requirePermission(Permission.CONSULTATION_READ),
  async (c) => {
    const consultation = await consultationsRepo.getConsultation(
      c.var.db,
      c.var.actor.organizationId,
      c.req.param("id")
    );
    if (!consultation) return c.json({ error: "not_found" }, 404);

    const [patient] = await c.var.db
      .select()
      .from(patients)
      .where(
        and(
          eq(patients.id, consultation.patientId),
          eq(patients.organizationId, c.var.actor.organizationId)
        )
      );

    const prescriptions = await consultationsRepo.listPrescriptions(
      c.var.db,
      c.var.actor.organizationId,
      consultation.id
    );

    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([595, 842]);
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const patientName = patient ? `${patient.firstName} ${patient.lastName}` : "Paciente";
    const dateStr = new Date(consultation.startedAt).toLocaleDateString("es-ES");

    page.setFont(boldFont);
    page.drawText(`Receta Médica — ${patientName}`, { x: 50, y: 800 });
    page.setFont(font);
    page.drawText(`Fecha: ${dateStr}`, { x: 50, y: 775 });
    page.drawText(`Consulta ID: ${consultation.id}`, { x: 50, y: 755 });
    page.drawText(`Médico ID: ${consultation.physicianId}`, { x: 50, y: 735 });

    let yPosition = 695;
    if (prescriptions.length === 0) {
      page.drawText("Sin prescripciones registradas.", { x: 50, y: yPosition });
    } else {
      for (const rx of prescriptions) {
        if (yPosition < 80) break;
        page.setFont(boldFont);
        page.drawText(`• ${rx.medicationName}`, { x: 50, y: yPosition });
        page.setFont(font);
        const details = [rx.strength, rx.dose, rx.frequency, rx.duration].filter(Boolean).join(" — ");
        page.drawText(details || "—", { x: 64, y: yPosition - 16, maxWidth: 480 });
        yPosition -= 42;
      }
    }

    const pdfBytes = await pdfDoc.save();
    const exportRow = await documentExportsRepo.createDocumentExport(
      c.var.db,
      c.var.actor.organizationId,
      {
        type: "prescription",
        sourceEntity: "consultation",
        sourceId: consultation.id,
        generatedBy: c.var.actor.userId,
        path: `inline://receta-${consultation.id}.pdf`,
        sizeBytes: pdfBytes.length,
      }
    );

    await writeAudit(c.var.db, {
      organizationId: c.var.actor.organizationId,
      actorId: c.var.actor.userId,
      action: "document.export",
      targetEntity: "document_export",
      targetId: exportRow?.id ?? consultation.id,
      summary: `Receta PDF (${prescriptions.length} prescripciones)`,
      ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
      userAgent: c.req.header("user-agent"),
    });

    return new Response(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="receta-${consultation.id}.pdf"`,
      },
    });
  }
);

app.post(
  "/appointments/:id/remind",
  requirePermission(Permission.APPOINTMENT_WRITE),
  async (c) => {
    const appointment = await appointmentsRepo.getAppointment(
      c.var.db,
      c.var.actor.organizationId,
      c.req.param("id")
    );
    if (!appointment) return c.json({ error: "not_found" }, 404);

    await writeAudit(c.var.db, {
      organizationId: c.var.actor.organizationId,
      actorId: c.var.actor.userId,
      action: "appointment.remind",
      targetEntity: "appointment",
      targetId: appointment.id,
      summary: "Email reminder stub triggered",
      ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
      userAgent: c.req.header("user-agent"),
    });

    return c.json({
      data: {
        appointmentId: appointment.id,
        status: "stub_sent",
        channel: "email_stub",
        startDate: appointment.startDate,
      },
    });
  }
);

// ---- Attachments (Phase 8: Documents with Supabase Storage) ----

app.post("/attachments", requirePermission(Permission.ATTACHMENT_WRITE), async (c) => {
  const body = await c.req.parseBody({ all: true });
  const file = body.file;
  if (!file || typeof (file as Blob).arrayBuffer !== "function") {
    return c.json({ error: "missing_file" }, 400);
  }
  const patientId = typeof body.patientId === "string" ? body.patientId : undefined;
  const consultationId =
    typeof body.consultationId === "string" ? body.consultationId : undefined;

  if (!patientId) return c.json({ error: "patient_required" }, 400);

  const patient = await patientsRepo.getPatient(c.var.db, c.var.actor.organizationId, patientId);
  if (!patient) return c.json({ error: "patient_not_found" }, 404);

  const blob = file as Blob & { name?: string };
  const buffer = Buffer.from(await blob.arrayBuffer());
  const filename = blob.name ?? "upload.bin";
  const contentType = blob.type || "application/octet-stream";

  const config = createStorageConfigFromEnv();
  const result = await uploadAttachment(
    config,
    c.var.actor.organizationId,
    patientId,
    buffer,
    filename,
    contentType
  );

  const row = await attachmentsRepo.createAttachment(c.var.db, c.var.actor.organizationId, {
    patientId,
    consultationId,
    fileName: filename,
    path: result.path,
    mimeType: contentType,
    sizeBytes: buffer.length,
    uploadedBy: c.var.actor.userId,
  });

  await writeAudit(c.var.db, {
    organizationId: c.var.actor.organizationId,
    actorId: c.var.actor.userId,
    action: "attachment.upload",
    targetEntity: "attachment",
    targetId: row.id,
    summary: `${filename} (${(buffer.length / 1024).toFixed(0)} KB)`,
    ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
    userAgent: c.req.header("user-agent"),
  });

  return c.json(row, 201);
});

app.get(
  "/patients/:id/attachments",
  requirePermission(Permission.ATTACHMENT_READ),
  async (c) => {
    const patient = await patientsRepo.getPatient(
      c.var.db,
      c.var.actor.organizationId,
      c.req.param("id")
    );
    if (!patient) return c.json({ error: "patient_not_found" }, 404);

    const limit = Number(c.req.query("limit") ?? 20);
    const offset = Number(c.req.query("offset") ?? 0);
    const { data, total } = await attachmentsRepo.listAttachmentsByPatient(
      c.var.db,
      c.var.actor.organizationId,
      c.req.param("id"),
      { limit, offset }
    );
    return c.json({ data, total });
  }
);

app.get(
  "/attachments/:id/signed-url",
  requirePermission(Permission.ATTACHMENT_READ),
  async (c) => {
    const attachment = await attachmentsRepo.getAttachment(
      c.var.db,
      c.var.actor.organizationId,
      c.req.param("id")
    );
    if (!attachment) return c.json({ error: "not_found" }, 404);

    const config = createStorageConfigFromEnv();
    const { signedUrl, expiresAt } = await getSignedUrl(config, attachment.path, 3600);

    await writeAudit(c.var.db, {
      organizationId: c.var.actor.organizationId,
      actorId: c.var.actor.userId,
      action: "attachment.read",
      targetEntity: "attachment",
      targetId: attachment.id,
      ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
      userAgent: c.req.header("user-agent"),
    });

    return c.json({ signedUrl, expiresAt });
  }
);

app.delete(
  "/attachments/:id",
  requirePermission(Permission.ATTACHMENT_WRITE),
  async (c) => {
    const attachment = await attachmentsRepo.getAttachment(
      c.var.db,
      c.var.actor.organizationId,
      c.req.param("id")
    );
    if (!attachment) return c.json({ error: "not_found" }, 404);

    const config = createStorageConfigFromEnv();
    await deleteStorageObject(config, attachment.path);
    await attachmentsRepo.deleteAttachment(
      c.var.db,
      c.var.actor.organizationId,
      c.req.param("id")
    );

    await writeAudit(c.var.db, {
      organizationId: c.var.actor.organizationId,
      actorId: c.var.actor.userId,
      action: "attachment.delete",
      targetEntity: "attachment",
      targetId: attachment.id,
      ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
      userAgent: c.req.header("user-agent"),
    });

    return c.body(null, 204);
  }
);

app.use("/audit/*", sessionMiddleware());

app.get("/audit", requirePermission(Permission.AUDIT_READ), async (c) => {
  const logs = await listAuditLogs(c.var.db, c.var.actor.organizationId, {
    actorId: c.req.query("actorId") ?? undefined,
    targetEntity: c.req.query("targetEntity") ?? undefined,
    action: c.req.query("action") ?? undefined,
    fromDate: c.req.query("fromDate") ?? undefined,
    toDate: c.req.query("toDate") ?? undefined,
  });

  const uniqueActorIds = [...new Set(logs.map((log) => log.actorId))];
  const actorNameMap = new Map<string, string>();

  for (const actorId of uniqueActorIds) {
    const user = await c.var.db.query.users.findFirst({
      where: eq(users.id, actorId),
      columns: { name: true },
    });
    if (user) {
      actorNameMap.set(actorId, user.name);
    }
  }

  const logsWithActorNames = logs.map((log) => ({
    ...log,
    actorName: actorNameMap.get(log.actorId) ?? null,
  }));

  return c.json({ data: logsWithActorNames });
});

const ASSIGNABLE_ROLES = [
  "doctor",
  "receptionist",
  "administrator",
  "superadmin",
  "clinic-owner",
  "specialist",
  "assistant",
] as const;

type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

app.get("/users", sessionMiddleware(), requirePermission(Permission.USER_MANAGE), async (c) => {
  const rows = await c.var.db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      emailVerified: users.emailVerified,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.organizationId, c.var.actor.organizationId));
  return c.json({ data: rows });
});

app.patch(
  "/users/:id/role",
  sessionMiddleware(),
  requirePermission(Permission.USER_MANAGE),
  async (c) => {
    const body = await c.req.json().catch(() => null) as { role?: string } | null;
    const role = body?.role;
    if (!role || !(ASSIGNABLE_ROLES as readonly string[]).includes(role)) {
      return c.json({ error: "invalid_role", allowed: ASSIGNABLE_ROLES }, 400);
    }
    if (role === "superadmin" && c.var.actor.role !== "superadmin") {
      return c.json({ error: "forbidden_role_escalation" }, 403);
    }

    const [updated] = await c.var.db
      .update(users)
      .set({ role: role as AssignableRole, updatedAt: new Date() })
      .where(
        and(
          eq(users.id, c.req.param("id")),
          eq(users.organizationId, c.var.actor.organizationId)
        )
      )
      .returning({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        updatedAt: users.updatedAt,
      });

    if (!updated) return c.json({ error: "not_found" }, 404);

    await writeAudit(c.var.db, {
      organizationId: c.var.actor.organizationId,
      actorId: c.var.actor.userId,
      action: "user.role_change",
      targetEntity: "user",
      targetId: updated.id,
      summary: `Role updated to ${updated.role}`,
      ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip"),
      userAgent: c.req.header("user-agent"),
    });

    return c.json({ data: updated });
  }
);

app.onError((err, c) => {
  console.error("UNHANDLED", String(err), err?.stack);
  const msg = err?.message ?? "Internal Server Error";
  return c.json({ error: msg, stack: err?.stack?.split("\n").slice(1, 4).join("\n") }, 500);
});

export default app;
