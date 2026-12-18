import { examSender, examUsesMock } from "@/lib/exam/examApi";
import { reportQueryKeys, type ReportPayload, type ReportSignature, type ReportVariant } from "@/lib/exam/report/reportPayload";
import type { CrudResult } from "@/lib/setup/crudTypes";

// ---------------------------------------------------------------------------
// LIVE REPORT PREVIEW (EXAM_LIVE.rpViewer) — backend main 039184d.
//
//   GET erp/report-cards/preview?class_arm_id=&term_id=&variant=&student_id=&exam_id=
//     Read-only (no PDF render, no S3, no report-card / version /
//     published_at change). Same query as POST report-cards/generate
//     (class_arm_id, term_id, variant required; student_id, exam_id
//     optional; no exam_id = the term's latest active exam — the same
//     resolution publish uses). Permission: examinations.view + results scope.
//     -> { note, meta { variant, attainment_display (weight|grade),
//            grade_key [{grade, weight, is_pass}], progressive_points,
//            show_grade_book, show_va, result_title, report_date,
//            points [{exam_id, point, show_grade_book, show_va, is_report_point}] },
//          school { name, report_display_name, motto, mission_statement,
//            logo_url, address, phone, email, website },
//          subject_stats,
//          students: [{ student_id, name, seat_no, gender, date_of_birth,
//            photo_file_id, grand_total, average, class_position,
//            overall_grade, cumulative_average, attendance {present, absent,
//            total}, gpa, aggregate {va_average},
//            remarks { form_tutor {name, comment}, boarding_house {…} },
//            signatures: [{ role, name, signature_url }]   (ARRAY; url is
//              "/api/v1/erp/files/<id>/download-url" or ""),
//            term_remarks [{type, body, is_final}],
//            traits [{domain, name, descriptor}],
//            subjects: [{ subject_id, name, status, visible, total, grade,
//              grade_weight, gpa, cag, mtg, value_added, remark, is_pass,
//              subject_position, cumulative_average, unit, ca, exam,
//              components, teacher, comment, class_average, class_highest,
//              class_lowest, earlier_terms }] }] }
//
// This is NOT the template payload: it's mapped below the way the backend's
// PDF renderer maps the same data (report-chromium.payload.ts
// buildChromiumReportPayload), so the on-screen report matches the PDF.
// What the preview doesn't carry comes from the screen it's opened on:
// template id (School Type → result template), term / session names,
// class / arm, admission no., stamped. Signature / photo URLs point at the
// files API (JSON, auth) — resolved here to signed URLs the frame can load.
//
// Mapped beyond what the PDF fills today (the preview carries them; FLAGGED
// for Muntajir so the PDF matches): subjects' ca / exam / teacher / class
// stats, remarks.head_teacher (term remark head_teacher|principal).
//
// PR #52 additions (backend eeb0307 "unify preview and PDF payload"):
//   meta.grade_ranges [{grade, min, max, remark, weight, gpa, is_pass,
//     show_on_report}]                         -> grade_key
//   meta.rating_key [{rating, descriptor, descriptors}] -> traits.rating_key
//   subjects[].ca_max / exam_max (sum of the exam structure's ca / exam
//     leaves; null = none)                     -> meta.points[ca|exam].max
//   subjects[].component_rows [{label, score, max, kind ca|exam}]
//                                              -> subjects[].components
//   students[].traits [{domain, skill, name, value, descriptor}]
//     (assessed rows only, School Type master order; skill null = no
//     matching master)                         -> traits.psychomotor / affective
//   Remark: the subject's own remark, else its grade's band remark from
//   grade_ranges (derived here, display only).
// Round 2: attendance.total -> total_days too (school days);
// subjects_counted derived (shown subjects with a total).
// Not in the preview (backend): admission number (only seat_no), term
// start / end and resumption dates, class size (out_of), and the CA
// point's component scores on a Full report (component_scores are read
// from the report's own exam only).
// Still empty: earlier terms; meta.points labels (General templates don't
// print them; empty keeps the print file name as before).
// ---------------------------------------------------------------------------

const send = examSender("rpViewer");

/** What the screen knows that the preview doesn't carry. */
export type LivePreviewContext = {
  armId: string;
  termId: string;
  termName: string;
  yearId: string;
  yearName: string;
  className: string;
  armName: string;
  assessmentMode: "component_based" | "grade_based";
  /** The class's School Type → its result template; null = none assigned (the viewer says so). */
  templateId: string | null;
  admissionNo: string;
  stamped: boolean;
  /** View Details' exam; omitted on the arm row (the backend's default, as publish). */
  examId?: string | null;
};

export function liveReportPreviewEnabled(): boolean {
  return !examUsesMock("rpViewer");
}

/** Under reportQueryKeys.all: a View Details save (which invalidates it) refreshes an open preview. */
export function liveReportPreviewQueryKey(studentId: string, context: LivePreviewContext, variant: ReportVariant) {
  return [...reportQueryKeys.all, "rp-preview", studentId, context.armId, context.termId, context.examId ?? "", variant, context.templateId ?? ""] as const;
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The backend's pickRemarkBody: the first non-empty body of the first type that has one. */
function pickRemark(rows: Array<{ type: string; body: string }>, types: string[]): string | null {
  for (const type of types) {
    const match = rows.find((row) => row.type === type && row.body.trim());
    if (match) return match.body;
  }
  return null;
}

/** report-chromium classDisplay: "<class> <arm>", the class alone when the arm repeats it. */
function classDisplay(className: string, armName: string): string {
  const collapse = (value: string) => value.replace(/\s+/g, " ").trim();
  const cls = collapse(className);
  const arm = collapse(armName);
  return !arm || cls.toLowerCase() === arm.toLowerCase() ? cls : `${cls} ${arm}`;
}

/** "/api/v1/erp/files/<id>/download-url" → <id>. */
function fileIdOf(url: unknown): string | null {
  const match = typeof url === "string" ? url.match(/\/erp\/files\/([^/?#]+)\/download-url/) : null;
  return match ? decodeURIComponent(match[1]) : null;
}

/** A stored image as a short-lived signed URL the frame can load; null when it can't be had (the template hides it). */
async function signedImageUrl(fileId: string | null): Promise<string | null> {
  if (!fileId) return null;
  const result = await send("GET", `erp/files/${encodeURIComponent(fileId)}/download-url?disposition=inline`, undefined, (data) => str(rec(data).url));
  return result.ok ? result.data : null;
}

type WireSignature = { role: string; name: string; fileId: string | null };

/** meta.grade_ranges -> grade_key (report-chromium gradeKey). */
function gradeKeyOf(value: unknown): ReportPayload["grade_key"] {
  return arr(value)
    .map(rec)
    .filter((band) => typeof band.grade === "string" && band.grade.trim() !== "")
    .map((band) => ({
      grade: String(band.grade),
      min: num(band.min),
      max: num(band.max),
      remark: str(band.remark) ?? "",
      show_on_report: band.show_on_report !== false,
      gpa: num(band.gpa),
      weight: num(band.weight),
    }));
}

/** meta.rating_key -> traits.rating_key. */
function ratingKeyOf(value: unknown): ReportPayload["traits"]["rating_key"] {
  return arr(value)
    .map(rec)
    .filter((row) => str(row.rating) !== null)
    .map((row) => {
      const descriptors: Record<string, string> = {};
      for (const [domain, text] of Object.entries(rec(row.descriptors))) if (typeof text === "string" && text.trim()) descriptors[domain] = text;
      return { rating: String(row.rating), descriptor: str(row.descriptor) ?? "", descriptors };
    });
}

/** students[].traits of one domain -> the template's rows (report-chromium chromiumTrait); rating = the level's value as text. */
function traitsOf(value: unknown, domain: "psychomotor" | "affective"): ReportPayload["traits"]["psychomotor"] {
  return arr(value)
    .map(rec)
    .filter((row) => row.domain === domain)
    .map((row) => {
      const rating = num(row.value);
      return { skill: str(row.skill) ?? "", rating: rating === null ? null : String(rating), descriptor: str(row.descriptor) ?? str(row.name) };
    });
}

/** subjects[].component_rows -> components (General score leaves). */
function componentsOf(value: unknown): ReportPayload["subjects"][number]["components"] {
  return arr(value)
    .map(rec)
    .filter((row) => (row.kind === "ca" || row.kind === "exam") && num(row.max) !== null)
    .map((row) => ({
      label: typeof row.label === "string" ? row.label : "",
      score: num(row.score) ?? str(row.score),
      max: num(row.max) as number,
      kind: row.kind as "ca" | "exam",
    }));
}

/** The preview's student, mapped onto the template payload. Exported for the offline check. */
export function previewToReportPayload(
  data: unknown,
  studentId: string,
  context: LivePreviewContext,
  images: { photo: string | null; signatures: Record<string, string | null> },
): ReportPayload | null {
  const body = rec(data);
  const meta = rec(body.meta);
  const school = rec(body.school);
  const student = rec(arr(body.students).find((row) => rec(row).student_id === studentId));
  if (typeof student.student_id !== "string" || (meta.variant !== "progress" && meta.variant !== "full")) return null;

  const allSubjects = arr(student.subjects).map(rec);
  const subjects = allSubjects.filter((s) => s.visible !== false);
  const termRemarks = arr(student.term_remarks)
    .map(rec)
    .map((row) => ({ type: typeof row.type === "string" ? row.type : "", body: typeof row.body === "string" ? row.body : "" }));
  const remarks = rec(student.remarks);
  const formTutor = rec(remarks.form_tutor);
  const boardingHouse = rec(remarks.boarding_house);
  const attendance = rec(student.attendance);

  // Signatures: the preview's array -> the template's three slots (report-chromium buildChromiumSignatures).
  const signatureRows: WireSignature[] = arr(student.signatures).map((row) => {
    const r = rec(row);
    return { role: typeof r.role === "string" ? r.role : "", name: str(r.name) ?? "", fileId: fileIdOf(r.signature_url) };
  });
  const slot = (role: string): ReportSignature | null => {
    const row = signatureRows.find((item) => item.role === role);
    return row?.name ? { name: row.name, signature_url: images.signatures[role] ?? null } : null;
  };
  const signatures = { head_teacher: slot("head_teacher"), principal: slot("principal"), class_teacher: slot("class_teacher") };
  // The templates print the lead signer's remark from remarks.head_teacher (Principal-led reports too).
  const leadTypes = signatures.head_teacher ? ["head_teacher", "principal"] : ["principal", "head_teacher"];

  const gradeKey = gradeKeyOf(meta.grade_ranges);
  /** A grade's band remark (the first band with that grade). */
  const bandRemark = (grade: string | null) => (grade ? str(gradeKey.find((band) => band.grade === grade)?.remark) : null);
  const general = context.assessmentMode === "component_based";
  // The structure is the exam's, so every subject carries the same maxima: the first subject that has one.
  const maxOf = (key: "ca_max" | "exam_max") => subjects.map((s) => num(s[key])).find((value) => value !== null) ?? null;
  const points: ReportPayload["meta"]["points"] = general
    ? (meta.variant === "progress" ? (["ca"] as const) : (["ca", "exam"] as const)).map((kind) => ({
        label: "",
        kind,
        max: maxOf(kind === "ca" ? "ca_max" : "exam_max"),
        show_grade_book: true,
      }))
    : [];

  const mappedSubjects: ReportPayload["subjects"] = subjects.map((s) => ({
    name: typeof s.name === "string" ? s.name : "",
    teacher_name: str(s.teacher),
    components: general ? componentsOf(s.component_rows) : [],
    ca: num(s.ca),
    exam: num(s.exam),
    total: num(s.total),
    grade: str(s.grade),
    grade_weight: num(s.grade_weight),
    gpa: num(s.gpa),
    remark: str(s.remark) ?? bandRemark(str(s.grade)),
    position: num(s.subject_position),
    cag: str(s.cag),
    mtg: str(s.mtg),
    va: num(s.value_added),
    comment: str(s.comment) ?? str(s.remark),
    redacted: false,
    units: num(s.unit),
    class_highest: num(s.class_highest),
    class_lowest: num(s.class_lowest),
    class_average: num(s.class_average),
    cumulative_average: num(s.cumulative_average),
    earlier_terms: [],
    history: [],
  }));
  // report-chromium subjectsPassed: graded subjects in a pass band (is_pass === true).
  const subjectsPassed = subjects.filter((s) => str(s.grade) !== null && s.is_pass === true).length;
  const gender = typeof student.gender === "string" ? student.gender.trim().toLowerCase() : "";
  const formTutorComment = str(formTutor.comment);

  return {
    meta: {
      template_id: context.templateId,
      variant: meta.variant,
      academic_year: { id: context.yearId, name: context.yearName },
      term: { id: context.termId, name: context.termName, number: 0, start_date: null, end_date: null },
      points,
      current_point_index: null,
      show_va: meta.show_va === true,
      pages: 1,
      generated_at: new Date().toISOString(),
      scope: subjects.length < allSubjects.length ? "own_subjects" : "full",
      assessment_mode: context.assessmentMode,
      attainment_display: meta.attainment_display === "grade" || meta.attainment_display === "label" ? "label" : "weight",
    },
    school: {
      name: str(school.report_display_name) ?? str(school.name) ?? "",
      logo_url: str(school.logo_url),
      address: str(school.address),
      phone: str(school.phone),
      email: str(school.email),
      website: str(school.website),
      motto: str(school.motto),
      mission_statement: str(school.mission_statement),
    },
    result_title: str(meta.result_title),
    report_date: str(meta.report_date),
    signatures,
    stamped: context.stamped,
    student: {
      full_name: typeof student.name === "string" ? student.name : "",
      admission_no: context.admissionNo || str(student.seat_no) || "",
      class: context.className.trim(),
      arm: context.armName.trim(),
      class_display: classDisplay(context.className, context.armName),
      gender: gender === "male" || gender === "female" ? gender : null,
      dob: str(student.date_of_birth),
      photo_url: images.photo,
      resumption_date: null,
    },
    attendance: {
      present: num(attendance.present),
      absent: num(attendance.absent),
      // attendance.total = the term's school days (term dates on Settings working days); also Times School Opened, as the PDF.
      total_days: num(attendance.total),
      time_school_opened: num(attendance.total),
    },
    subjects: mappedSubjects,
    aggregate: {
      grand_total: num(student.grand_total),
      average: num(student.average),
      overall_grade: str(student.overall_grade),
      class_position: num(student.class_position),
      gpa: num(student.gpa),
      cumulative_average: num(student.cumulative_average),
      out_of: null,
      // Shown subjects with a total (the results engine's counted set); unknown when the payload is own-subjects scoped.
      subjects_counted: subjects.length < allSubjects.length ? null : subjects.filter((s) => num(s.total) !== null).length,
      subjects_passed: subjectsPassed,
      marks_obtainable: null,
      class_average: null,
      earlier_terms: [],
      va_average: num(rec(student.aggregate).va_average),
    },
    traits: {
      psychomotor: traitsOf(student.traits, "psychomotor"),
      affective: traitsOf(student.traits, "affective"),
      engagement: null,
      learning_behaviour: null,
      boarding: null,
      form_tutor_comment: formTutorComment,
      comment_grades: null,
      rating_key: ratingKeyOf(meta.rating_key),
    },
    remarks: {
      class_teacher: formTutorComment ?? pickRemark(termRemarks, ["class_teacher", "form_tutor"]),
      head_teacher: pickRemark(termRemarks, leadTypes),
      form_tutor: str(formTutor.name) || formTutorComment ? { name: str(formTutor.name), comment: formTutorComment } : null,
      boarding_house: str(boardingHouse.name) || str(boardingHouse.comment) ? { name: str(boardingHouse.name), comment: str(boardingHouse.comment) } : null,
    },
    grade_key: gradeKey,
  };
}

/** One student's on-screen report: the read-only preview, mapped, with its images signed. */
export async function getLiveReportPreview(studentId: string, context: LivePreviewContext, variant: ReportVariant): Promise<CrudResult<ReportPayload>> {
  const query = new URLSearchParams({ class_arm_id: context.armId, term_id: context.termId, variant, student_id: studentId });
  if (context.examId) query.set("exam_id", context.examId);
  const raw = await send("GET", `erp/report-cards/preview?${query}`, undefined, (data) => (data && typeof data === "object" ? data : null));
  if (!raw.ok) return raw;

  const student = rec(arr(rec(raw.data).students).find((row) => rec(row).student_id === studentId));
  const signatureFiles = arr(student.signatures).map((row) => ({ role: String(rec(row).role ?? ""), fileId: fileIdOf(rec(row).signature_url) }));
  const [photo, ...signed] = await Promise.all([
    signedImageUrl(typeof student.photo_file_id === "string" ? student.photo_file_id : null),
    ...signatureFiles.map((item) => signedImageUrl(item.fileId)),
  ]);
  const signatures = Object.fromEntries(signatureFiles.map((item, index) => [item.role, signed[index] ?? null]));

  const payload = previewToReportPayload(raw.data, studentId, context, { photo, signatures });
  return payload ? { ok: true, data: payload } : { ok: false, kind: "server" };
}
