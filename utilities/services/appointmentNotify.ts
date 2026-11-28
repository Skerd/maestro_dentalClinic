import type {ClientSession} from "mongoose";
import {CONSTANTS} from "@coreModule/environment";
import {emitNotificationEvent} from "@coreModule/domain/notifications/notificationEventBus";
import {nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import {runAfterCommit} from "@coreModule/utilities/middlewares/transactionUtils";
import {generateRecordAccessToken} from "@coreModule/utilities/security/recordAccessToken";
import {sendMessagingNotification} from "@coreModule/utilities/messaging/messagingDispatchService";
import {APPOINTMENT_LINK_PURPOSE} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/appointment/appointment.constants";
import type {IAppointment} from "@dentalClinicModule/database/schemas/appointment/appointment";
import {clinicConfigService} from "@dentalClinicModule/database/schemas/clinicConfig/clinicConfig.service";
import {patientService} from "@dentalClinicModule/database/schemas/patient/patient.service";
import {NotificationEventCodes} from "@dentalClinicModule/domain/notifications/notificationEventCodes";
import {patientSmsText, type PatientMessageKind} from "@dentalClinicModule/utilities/emails/sendPatientMail";
import {dispatchPatientAppointmentEmail} from "@dentalClinicModule/utilities/emails/patientEmailDispatch";
import {appointmentEmailEventType} from "@dentalClinicModule/kafka/kafkaProducer";
import {companySiteUrl, portalAccountUrl} from "@coreModule/utilities/marketing/portalCompanies";

import {companyService} from "@coreModule/database/schemas/company/company.service";
import {clinicAlertReceivers} from "./clinicAlertReceivers";
function formatLocal(date: Date, timeZone: string, languageCode: string): string {
    return new Intl.DateTimeFormat(languageCode, {timeZone, dateStyle: "full", timeStyle: "short"}).format(date);
}

/** A fresh guest link for the appointment's current version. */
export function manageTokenFor(appointment: IAppointment): string {
    return generateRecordAccessToken({
        purpose: APPOINTMENT_LINK_PURPOSE,
        companyId: nestedEntityToRef(appointment.company),
        recordId: appointment._id,
        version: appointment.manageTokenVersion,
    });
}

/**
 * The language to write to the appointment's patient in (FE-08): their folder's preferred language, read when the
 * message goes out so a later change applies; the platform default for a booking without a folder. Never the
 * language of whoever triggered the message (a staff member, the reminder job).
 */
async function patientLanguageOf(appointment: IAppointment): Promise<string> {
    const patientId = nestedEntityToRef(appointment.patientRecord);
    const patient = patientId ? await patientService.findById(patientId, {}, undefined, "preferredLanguage") : null;
    return patient?.preferredLanguage ?? CONSTANTS.DEFAULT_LANGUAGE ?? "en-US";
}

/**
 * Tells the patient about their appointment once the caller's transaction has
 * committed (right away without one): an email through its kind's Kafka topic (D188), plus a text for reminders when
 * the clinic turned that on, in the patient's language. Messages say when, where and with whom; the
 * treatment is named only if the clinic opted in, since it can reveal a condition.
 */
export async function notifyPatient(
    kind: PatientMessageKind,
    appointment: IAppointment,
    ctx: {session?: ClientSession | null; languageCode: string},
): Promise<void> {
    await runAfterCommit(ctx.session, async () => {
        const companyId = nestedEntityToRef(appointment.company);
        const [company, config, languageCode] = await Promise.all([
            companyService.findById(companyId, {}, undefined, "name siteSlug"),
            clinicConfigService.findForCompany(companyId, {languageCode: ctx.languageCode}),
            patientLanguageOf(appointment),
        ]);
        if (!company) return;
        const {snapshot, patient} = appointment;
        const message = {
            kind,
            companyId: String(companyId),
            companyName: company.name,
            languageCode,
            email: patient.email,
            fullName: `${patient.firstName} ${patient.lastName}`.trim(),
            number: appointment.number,
            when: formatLocal(appointment.startAt, snapshot.timezone, languageCode),
            practitionerName: snapshot.practitionerName,
            location: [snapshot.locationName, snapshot.locationAddress].filter(Boolean).join(", "),
            serviceName: config?.includeServiceInMessages ? snapshot.serviceName : undefined,
            manageToken: manageTokenFor(appointment),
            manageUrl: companySiteUrl({_id: company._id, siteSlug: company.siteSlug}, "/dentists/manage"),
            // A guest booking is in no account (yet): the link would open an account without it.
            accountUrl: appointment.customer ? portalAccountUrl() : undefined,
        };
        await dispatchPatientAppointmentEmail({...message, eventType: appointmentEmailEventType(kind), timestamp: Date.now(), appointmentId: appointment._id.toString()});
        if (kind === "reminder" && config?.reminderSms && patient.phone) {
            await sendMessagingNotification({to: patient.phone, body: patientSmsText(message), channel: "sms", companyId});
        }
    });
}

/** In-app alert to the staff listed in the clinic settings, else its admins. */
export async function notifyClinicStaff(
    code: (typeof NotificationEventCodes)[keyof typeof NotificationEventCodes],
    appointment: IAppointment,
    ctx: {session?: ClientSession | null; languageCode: string},
): Promise<void> {
    const companyId = nestedEntityToRef(appointment.company);
    const config = await clinicConfigService.findForCompany(companyId, {languageCode: ctx.languageCode});
    const receiverIds = await clinicAlertReceivers(companyId, config?.notifyUsers);
    if (!receiverIds.length) return;
    await runAfterCommit(ctx.session, async () => {
        emitNotificationEvent(code, {
            receiverIds,
            payload: {
                companyId: String(companyId),
                languageCode: ctx.languageCode,
                appointmentId: appointment._id.toString(),
                number: appointment.number,
                when: formatLocal(appointment.startAt, appointment.snapshot.timezone, ctx.languageCode),
            },
        });
    });
}
