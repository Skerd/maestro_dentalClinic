import type {ObjectId} from "mongodb";
import {companySiteUrl} from "@coreModule/utilities/marketing/portalCompanies";
import type {ClientSession} from "mongoose";
import {clientHostFor} from "@coreModule/environment";
import {emitNotificationEvent} from "@coreModule/domain/notifications/notificationEventBus";
import {nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import {runAfterCommit} from "@coreModule/utilities/middlewares/transactionUtils";
import type {IClinicInquiry} from "@dentalClinicModule/database/schemas/clinicInquiry/clinicInquiry";
import {clinicConfigService} from "@dentalClinicModule/database/schemas/clinicConfig/clinicConfig.service";
import {NotificationEventCodes} from "@dentalClinicModule/domain/notifications/notificationEventCodes";
import type {InquiryMessage, InquiryMessageKind} from "@dentalClinicModule/utilities/emails/sendPatientMail";
import {dispatchPatientInquiryEmail} from "@dentalClinicModule/utilities/emails/patientEmailDispatch";
import {inquiryEmailEventType} from "@dentalClinicModule/kafka/kafkaProducer";

import {userService} from "@coreModule/database/schemas/user/user.service";
import {companyService} from "@coreModule/database/schemas/company/company.service";
import {clinicAlertReceivers} from "./clinicAlertReceivers";
type NotifyCtx = {session?: ClientSession | null; languageCode: string};

/**
 * The patient's case behind their login: on the clinic's own site when the request was sent from there, so the link
 * keeps the clinic's brand and the session the patient signed in with (TD-B296); else on the portal.
 */
export function patientCaseUrl(requestGroup: string, site?: {_id: ObjectId; siteSlug?: string | null}): string {
    const path = `/account?case=${encodeURIComponent(requestGroup)}`;
    return site ? companySiteUrl(site, path) : `${clientHostFor("portal")}${path}`;
}

/** Where to write to a portal patient: the email they gave, else their account's. */
async function patientEmail(inquiry: IClinicInquiry): Promise<string | undefined> {
    if (inquiry.contact.email) return inquiry.contact.email;
    const accountId = nestedEntityToRef(inquiry.account);
    if (!accountId) return undefined;
    const account = await userService.findById(accountId, {}, undefined, "username");
    return account?.username;
}

/**
 * In-app alert to the clinic's request watchers and the assignee, after the caller's
 * transaction commits. It carries the reference only, never health details.
 */
export async function notifyInquiryStaff(
    code: (typeof NotificationEventCodes)[keyof typeof NotificationEventCodes],
    inquiry: IClinicInquiry,
    ctx: NotifyCtx,
): Promise<void> {
    const companyId = nestedEntityToRef(inquiry.company);
    const config = await clinicConfigService.findForCompany(companyId, {languageCode: ctx.languageCode});
    const assignee = nestedEntityToRef(inquiry.assignedTo);
    const receiverIds = [...new Set([
        ...(await clinicAlertReceivers(companyId, config?.inquiryNotifyUsers)),
        ...(assignee ? [String(assignee)] : []),
    ])];
    if (!receiverIds.length) return;
    await runAfterCommit(ctx.session, async () => {
        emitNotificationEvent(code, {
            receiverIds,
            payload: {
                companyId: String(companyId),
                languageCode: ctx.languageCode,
                inquiryId: inquiry._id.toString(),
                number: inquiry.number,
            },
        });
    });
}

/** The person a request was just assigned to hears about it, unless they assigned it to themselves (DT-26). */
export async function notifyInquiryAssignee(inquiry: IClinicInquiry, assignedBy: string | undefined, ctx: NotifyCtx): Promise<void> {
    const assignee = nestedEntityToRef(inquiry.assignedTo);
    if (!assignee || String(assignee) === assignedBy) return;
    await runAfterCommit(ctx.session, async () => {
        emitNotificationEvent(NotificationEventCodes.INQUIRY_ASSIGNED, {
            receiverIds: [String(assignee)],
            payload: {companyId: String(nestedEntityToRef(inquiry.company)), languageCode: ctx.languageCode, inquiryId: inquiry._id.toString(), number: inquiry.number},
        });
    });
}

/**
 * Email to a portal patient about their request at one clinic, after the caller's transaction
 * commits, through its kind's Kafka topic (D188). Leads the clinic entered itself have no portal case, so nothing is sent for them.
 */
export async function notifyInquiryPatient(
    kind: Exclude<InquiryMessageKind, "requestSent">,
    inquiry: IClinicInquiry,
    extra: Pick<InquiryMessage, "requested" | "note">,
    ctx: NotifyCtx,
): Promise<void> {
    if (!inquiry.requestGroup) return;
    const requestGroup = inquiry.requestGroup;
    await runAfterCommit(ctx.session, async () => {
        const companyId = nestedEntityToRef(inquiry.company);
        const [company, email] = await Promise.all([companyService.findById(companyId, {}, undefined, "name siteSlug"), patientEmail(inquiry)]);
        if (!company || !email) return;
        await dispatchPatientInquiryEmail({
            eventType: inquiryEmailEventType(kind),
            timestamp: Date.now(),
            companyId: String(companyId),
            recordId: inquiry._id.toString(),
            kind,
            senderCompanyId: String(companyId),
            companyName: company.name,
            languageCode: inquiry.contact.preferredLanguage,
            email,
            fullName: `${inquiry.contact.firstName} ${inquiry.contact.lastName}`.trim(),
            number: inquiry.number,
            ...extra,
            caseUrl: patientCaseUrl(requestGroup, inquiry.sentFromSite && companyId ? {_id: companyId, siteSlug: company.siteSlug} : undefined),
        });
    });
}

/** The clinic whose site a request was sent from, with its site address; none for a request from the portal. */
function siteOf(inquiry: IClinicInquiry, clinics: {_id?: unknown; siteSlug?: string | null}[]): {_id: ObjectId; siteSlug?: string | null} | undefined {
    const companyId = nestedEntityToRef(inquiry.company);
    if (!inquiry.sentFromSite || !companyId) return undefined;
    return {_id: companyId, siteSlug: clinics.find((clinic) => String(clinic._id) === String(companyId))?.siteSlug};
}

/** One confirmation for a request sent to several clinics, from the platform. */
export async function notifyRequestSent(
    inquiries: IClinicInquiry[],
    platform: {companyId: string; name: string},
    ctx: NotifyCtx,
): Promise<void> {
    const [first] = inquiries;
    if (!first?.requestGroup) return;
    const requestGroup = first.requestGroup;
    await runAfterCommit(ctx.session, async () => {
        const [clinics, email] = await Promise.all([
            companyService.find({_id: {$in: inquiries.map((inquiry) => nestedEntityToRef(inquiry.company))}}, {}, undefined, "name siteSlug", {name: 1}),
            patientEmail(first),
        ]);
        if (!email) return;
        await dispatchPatientInquiryEmail({
            eventType: inquiryEmailEventType("requestSent"),
            timestamp: Date.now(),
            companyId: platform.companyId,
            recordId: requestGroup,
            kind: "requestSent",
            senderCompanyId: platform.companyId,
            companyName: platform.name,
            languageCode: first.contact.preferredLanguage,
            email,
            fullName: `${first.contact.firstName} ${first.contact.lastName}`.trim(),
            clinics: clinics.map((clinic) => clinic.name),
            // Sent from one clinic's site: the case opens there (TD-B296).
            caseUrl: patientCaseUrl(requestGroup, siteOf(first, clinics)),
        });
    });
}
