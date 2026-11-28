import {ObjectId} from "mongodb";
import {apiValidationException} from "armonia/src/modules/core/helpers/exceptions";
import {nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import {
    INFO_REQUEST_KINDS,
    INQUIRY_OPEN_STATUSES,
    MEDICAL_HISTORY_QUESTIONS,
    MEDICAL_HISTORY_VERSION,
    type InfoRequestKind,
    type InquiryStatus,
    type MedicalHistoryAnswer,
    type MedicalHistoryQuestion,
} from "armonia/src/modules/dentalClinic/constants";
import type {InquiryTimelineEvent} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/clinicInquiry/clinicInquiry.dto";
import type {IClinicInquiry} from "@dentalClinicModule/database/schemas/clinicInquiry/clinicInquiry";
import {NotificationEventCodes} from "@dentalClinicModule/domain/notifications/notificationEventCodes";
import type {ClinicCtx} from "./appointmentBooking";
import {claimPatientUploads, idsOf, inquiryCompanyId, shareFiles, unshareFiles} from "./inquiryIntake";
import {notifyInquiryAssignee, notifyInquiryPatient, notifyInquiryStaff} from "./inquiryNotify";
import {findOrCreatePatient, keepMedicalHistory} from "./patientRecords";
import type {IMedicalHistory} from "@dentalClinicModule/database/schemas/shared/medicalHistory";

import {patientService} from "@dentalClinicModule/database/schemas/patient/patient.service";
import {clinicMessageService} from "@dentalClinicModule/database/schemas/clinicMessage/clinicMessage.service";
import {treatmentPlanService} from "@dentalClinicModule/database/schemas/treatmentPlan/treatmentPlan.service";
import {userService} from "@coreModule/database/schemas/user/user.service";
type Actor = {userId?: string | ObjectId; now?: Date};

const byOf = (userId?: string | ObjectId) => (userId && ObjectId.isValid(String(userId)) ? new ObjectId(String(userId)) : undefined);

const isInfoKind = (value: string): value is InfoRequestKind => INFO_REQUEST_KINDS.some((kind) => kind === value);

export function isOpenInquiry(inquiry: Pick<IClinicInquiry, "status">): boolean {
    return INQUIRY_OPEN_STATUSES.includes(inquiry.status);
}

function assertStatus(inquiry: IClinicInquiry, allowed: readonly InquiryStatus[], languageCode: string): void {
    if (!allowed.includes(inquiry.status)) {
        throw apiValidationException("inquiry_invalid_status", "", null, languageCode);
    }
}

function record(inquiry: IClinicInquiry, event: InquiryTimelineEvent, actor: Actor, note?: string): Date {
    const at = actor.now ?? new Date();
    inquiry.timeline.push({event, at, by: byOf(actor.userId), ...(note ? {note} : {})});
    return at;
}

/** The first thing the clinic does for the patient: the response time the portal reports. */
export function markResponded(inquiry: IClinicInquiry, at: Date): void {
    if (!inquiry.firstResponseAt) inquiry.firstResponseAt = at;
    if (inquiry.status === "new") inquiry.status = "in_review";
}

/** Info requests the patient has not answered yet. */
export function openInfoRequests(inquiry: Pick<IClinicInquiry, "infoRequests">): InfoRequestKind[] {
    return inquiry.infoRequests.filter((request) => !request.fulfilledAt).map((request) => request.kind);
}

/**
 * Staff opened the request: it moves into review. Opening is not an answer, so the response time the portal shows
 * ("Usually answers in") is set only by what the patient sees: a message, an ask, a quote or a decline (DT-19).
 */
export async function startInquiryReview(inquiry: IClinicInquiry, actor: Actor, ctx: ClinicCtx): Promise<void> {
    assertStatus(inquiry, ["new"], ctx.languageCode);
    record(inquiry, "review_started", actor);
    inquiry.status = "in_review";
    await inquiry.save({session: ctx.session});
}

/** The clinic asks for what it needs to quote (an OPG, a CBCT, photos…). */
export async function requestInquiryInfo(
    inquiry: IClinicInquiry,
    input: Actor & {kinds: string[]; note?: string},
    ctx: ClinicCtx,
): Promise<void> {
    assertStatus(inquiry, INQUIRY_OPEN_STATUSES, ctx.languageCode);
    const kinds = [...new Set(input.kinds)].filter(isInfoKind);
    if (!kinds.length || kinds.length !== new Set(input.kinds).size) {
        throw apiValidationException("inquiry_invalid_info_kinds", "", null, ctx.languageCode);
    }
    const note = input.note?.trim() || undefined;
    const at = record(inquiry, "info_requested", input, note);
    const pending = new Set(openInfoRequests(inquiry));
    for (const kind of kinds) {
        if (!pending.has(kind)) inquiry.infoRequests.push({kind, requestedAt: at, requestedBy: byOf(input.userId), ...(note ? {note} : {})});
    }
    markResponded(inquiry, at);
    inquiry.status = "info_requested";
    await inquiry.save({session: ctx.session});
    await notifyInquiryPatient("infoRequested", inquiry, {requested: kinds, note}, ctx);
}

/**
 * What a clinic gives back when the request ends there without it (declined, lost, withdrawn): its access to the
 * patient's files, those attached to the request and those sent in its messages, and the medical history, which only
 * the clinic that treats the patient keeps (DT-08, DT-09). Its open quotes end too, so the patient is never offered an
 * Accept that fails (DT-04). The inquiry is saved by the caller.
 */
export async function releaseClinicAccess(inquiry: IClinicInquiry, ctx: ClinicCtx): Promise<void> {
    const companyId = inquiryCompanyId(inquiry);
    await treatmentPlanService.updateMany(
        {company: companyId, inquiry: inquiry._id, status: {$in: ["sent", "draft"]}},
        {$set: {status: "rejected"}, $push: {timeline: {event: "rejected", at: new Date(), note: inquiry.status}}},
        {session: ctx.session},
    );
    const messages = await clinicMessageService.find({company: companyId, inquiry: inquiry._id, from: "patient", deletedAt: null}, {session: ctx.session});
    const sentInChat = messages.flatMap((message) => idsOf(message.attachments));
    await unshareFiles([...idsOf(inquiry.files), ...sentInChat], companyId, ctx);
    inquiry.set("medicalHistory", undefined);
}

/**
 * Ends the inquiry at this clinic: `declined` when the clinic will not treat, `lost` when the
 * patient went elsewhere. The clinic loses access to the patient's files and medical history.
 */
export async function closeInquiry(
    inquiry: IClinicInquiry,
    input: Actor & {outcome: "declined" | "lost"; reason?: string},
    ctx: ClinicCtx,
): Promise<void> {
    assertStatus(inquiry, INQUIRY_OPEN_STATUSES, ctx.languageCode);
    const reason = input.reason?.trim() || undefined;
    const at = record(inquiry, input.outcome, input, reason);
    if (input.outcome === "declined") markResponded(inquiry, at);
    inquiry.status = input.outcome;
    inquiry.closedAt = at;
    inquiry.closeReason = reason;
    await releaseClinicAccess(inquiry, ctx);
    await inquiry.save({session: ctx.session});
    if (input.outcome === "declined") await notifyInquiryPatient("declined", inquiry, {note: reason}, ctx);
}

/** The patient no longer wants this clinic's answer. */
export async function withdrawInquiry(inquiry: IClinicInquiry, actor: Actor, ctx: ClinicCtx): Promise<void> {
    assertStatus(inquiry, INQUIRY_OPEN_STATUSES, ctx.languageCode);
    inquiry.status = "withdrawn";
    inquiry.closedAt = record(inquiry, "withdrawn", actor);
    await releaseClinicAccess(inquiry, ctx);
    await inquiry.save({session: ctx.session});
    await notifyInquiryStaff(NotificationEventCodes.INQUIRY_WITHDRAWN, inquiry, ctx);
}

/** The patient lets this clinic see their full name, email and phone numbers. */
export async function shareInquiryContact(inquiry: IClinicInquiry, actor: Actor, ctx: ClinicCtx): Promise<void> {
    if (inquiry.contactShared) return;
    assertStatus(inquiry, INQUIRY_OPEN_STATUSES, ctx.languageCode);
    inquiry.contactShared = true;
    record(inquiry, "contact_shared", actor);
    await inquiry.save({session: ctx.session});
    // The moment to call: the clinic hears at once (DT-26).
    await notifyInquiryStaff(NotificationEventCodes.INQUIRY_CONTACT_SHARED, inquiry, ctx);
}

/**
 * Marks what the patient answered as received. Once nothing is outstanding the request goes back to where it was: to
 * "Quoted" while one of its quotes waits for the patient (DT-17), else to the clinic's review. The inquiry is saved by
 * the caller.
 */
export async function fulfilInfoRequests(inquiry: IClinicInquiry, kinds: readonly InfoRequestKind[], at: Date, ctx: Pick<ClinicCtx, "session">): Promise<void> {
    for (const request of inquiry.infoRequests) {
        if (!request.fulfilledAt && kinds.includes(request.kind)) request.fulfilledAt = at;
    }
    if (inquiry.status !== "info_requested" || openInfoRequests(inquiry).length) return;
    const quoted = await treatmentPlanService.exists({inquiry: inquiry._id, status: "sent", deletedAt: null}, {session: ctx.session});
    inquiry.status = quoted ? "quoted" : "in_review";
}

/**
 * More files from the patient, optionally answering what the clinic asked for. Once nothing
 * is outstanding the inquiry goes back to the clinic's review.
 */
export async function attachInquiryFiles(
    inquiry: IClinicInquiry,
    input: Actor & {fileIds: string[]; fulfils?: string[]; owner: {accountId: ObjectId; platformCompanyId: ObjectId}},
    ctx: ClinicCtx,
): Promise<void> {
    assertStatus(inquiry, INQUIRY_OPEN_STATUSES, ctx.languageCode);
    // Files never answer the medical history: only the signed questionnaire does (DT-07).
    const fulfils = (input.fulfils ?? []).filter(isInfoKind).filter((kind) => kind !== "medical_history");
    const files = await claimPatientUploads(input.fileIds, input.owner, ctx);
    const known = new Set(idsOf(inquiry.files).map(String));
    const added = files.filter((file) => !known.has(String(file)));
    // Shared first: an inquiry may only reference files its clinic can open (D104).
    await shareFiles(added, [inquiryCompanyId(inquiry)], ctx);
    inquiry.set("files", [...idsOf(inquiry.files), ...added]);
    // Unread counts chat messages only; new files have their own alert and history line (LV-17).
    await fulfilInfoRequests(inquiry, fulfils, record(inquiry, "files_added", input), ctx);
    await inquiry.save({session: ctx.session});
    await notifyInquiryStaff(NotificationEventCodes.INQUIRY_FILES_ADDED, inquiry, ctx);
}

/**
 * The assignee gets the request's alerts, so they must be a member of the clinic's company: a role there, as the
 * company's user list reads membership.
 */
export async function assertClinicMember(companyId: ObjectId, userId: ObjectId, ctx: Pick<ClinicCtx, "session" | "languageCode">): Promise<void> {
    if (!(await userService.exists({_id: userId, "roles.company": companyId}, {session: ctx.session}))) {
        throw apiValidationException("inquiry_assignee_not_member", "", null, ctx.languageCode);
    }
}

export async function assignInquiry(inquiry: IClinicInquiry, input: Actor & {assignedTo?: string}, ctx: ClinicCtx): Promise<void> {
    if (input.assignedTo) await assertClinicMember(inquiryCompanyId(inquiry), new ObjectId(input.assignedTo), ctx);
    inquiry.set("assignedTo", input.assignedTo ? new ObjectId(input.assignedTo) : undefined);
    record(inquiry, "assigned", input);
    await inquiry.save({session: ctx.session});
    await notifyInquiryAssignee(inquiry, input.userId ? String(input.userId) : undefined, ctx);
}

/**
 * Opens (or finds) the patient's folder at this clinic from the inquiry. A portal patient must
 * have shared their contact first: the folder is the clinic's own record of them.
 */
export async function convertInquiry(inquiry: IClinicInquiry, actor: Actor, ctx: ClinicCtx): Promise<void> {
    assertStatus(inquiry, INQUIRY_OPEN_STATUSES, ctx.languageCode);
    if (!inquiry.contactShared) {
        throw apiValidationException("inquiry_contact_not_shared", "", null, ctx.languageCode);
    }
    const {contact} = inquiry;
    const patient = await findOrCreatePatient(
        {
            companyId: inquiryCompanyId(inquiry),
            accountId: nestedEntityToRef(inquiry.account),
            contact: {
                firstName: contact.firstName,
                lastName: contact.lastName,
                email: contact.email,
                phone: contact.phone,
                whatsapp: contact.whatsapp,
                country: nestedEntityToRef(contact.country),
            },
            source: inquiry.source,
            preferredLanguage: contact.preferredLanguage,
            now: actor.now,
        },
        ctx,
    );
    await keepMedicalHistory(patient, inquiry.medicalHistory, ctx);
    inquiry.set("patient", patient._id);
    inquiry.status = "converted";
    inquiry.closedAt = record(inquiry, "converted", actor);
    markResponded(inquiry, inquiry.closedAt);
    await inquiry.save({session: ctx.session});
}

/**
 * A signed questionnaire from its answers: every question answered once, in the questionnaire's order, a detail only
 * where the answer is not "no". The portal (per request) and the clinic's desk (for a folder, LV-06) both build it here.
 */
export function buildMedicalHistory(
    input: {answers: {question: string; answer: string; detail?: string}[]; medications?: string; signedName: string},
    now: Date,
    languageCode: string,
): IMedicalHistory {
    const questions = new Set(input.answers.map((row) => row.question));
    if (questions.size !== MEDICAL_HISTORY_QUESTIONS.length || MEDICAL_HISTORY_QUESTIONS.some((question) => !questions.has(question))) {
        throw apiValidationException("medical_history_incomplete", "", null, languageCode);
    }
    return {
        version: MEDICAL_HISTORY_VERSION,
        // In the questionnaire's order; a detail only where the answer is not "no".
        answers: MEDICAL_HISTORY_QUESTIONS.map((question) => {
            const row = input.answers.find((candidate) => candidate.question === question)!;
            const detail = row.answer !== "no" ? row.detail?.trim() : undefined;
            return {question: question as MedicalHistoryQuestion, answer: row.answer as MedicalHistoryAnswer, ...(detail ? {detail} : {})};
        }),
        ...(input.medications?.trim() ? {medications: input.medications.trim()} : {}),
        signedName: input.signedName.trim(),
        submittedAt: now,
    };
}

/**
 * The patient's signed questionnaire for one request: every question answered once. It goes to
 * each clinic still working the request (answering what they asked for), and to the folder of
 * the clinic they already chose.
 */
export async function submitMedicalHistory(
    inquiries: IClinicInquiry[],
    input: Actor & {
        answers: {question: string; answer: string; detail?: string}[];
        medications?: string;
        signedName: string;
    },
    ctx: ClinicCtx,
): Promise<IMedicalHistory> {
    const now = input.now ?? new Date();
    const history = buildMedicalHistory(input, now, ctx.languageCode);

    const open = inquiries.filter(isOpenInquiry);
    const chosen = inquiries.filter((inquiry) => inquiry.status === "converted" && inquiry.patient);
    if (!open.length && !chosen.length) throw apiValidationException("inquiry_invalid_status", "", null, ctx.languageCode);
    for (const inquiry of open) {
        inquiry.set("medicalHistory", history);
        // Not a message: it has its own alert and history line, and the unread count stays the chat's (LV-17).
        await fulfilInfoRequests(inquiry, ["medical_history"], record(inquiry, "medical_history", {...input, now}), ctx);
        await inquiry.save({session: ctx.session});
        await notifyInquiryStaff(NotificationEventCodes.INQUIRY_MEDICAL_HISTORY, inquiry, ctx);
    }
    for (const inquiry of chosen) {
        const patient = await patientService.findOne({_id: nestedEntityToRef(inquiry.patient), deletedAt: null}, {session: ctx.session});
        if (patient) await keepMedicalHistory(patient, history, ctx);
        inquiry.set("medicalHistory", history);
        record(inquiry, "medical_history", {...input, now});
        await inquiry.save({session: ctx.session});
        await notifyInquiryStaff(NotificationEventCodes.INQUIRY_MEDICAL_HISTORY, inquiry, ctx);
    }
    return history;
}
