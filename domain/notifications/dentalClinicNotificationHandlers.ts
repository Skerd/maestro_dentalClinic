import {ObjectId} from "mongodb";
import {type NotificationEvent, notificationEventBus} from "@coreModule/domain/notifications/notificationEventBus";
import {createAndPushNotification} from "@coreModule/domain/notifications/notificationDomainService";
import {NotificationImportance} from "@coreModule/database/schemas/notification/notification";
import {NotificationCategory} from "armonia/src/modules/core/api/user/private/notifications/notifications.enum";
import {NotificationEventCodes} from "@dentalClinicModule/domain/notifications/notificationEventCodes";
import {getLogger} from "@coreModule/loggers/serverLog";
import {receiverLanguage} from "@coreModule/domain/notifications/notificationTexts";
import {userService} from "@coreModule/database/schemas/user/user.service";

const logger = getLogger("dentalClinic_notifications");

type ClinicCode = (typeof NotificationEventCodes)[keyof typeof NotificationEventCodes];

// Staff alerts carry the reference (and booking time) only, never patient or treatment details.
const DESCRIPTIONS: Record<ClinicCode, (payload: Record<string, unknown>) => string> = {
    [NotificationEventCodes.APPOINTMENT_NEW]: (p) => `New appointment ${p.number ?? ""} on ${p.when ?? ""}`,
    [NotificationEventCodes.APPOINTMENT_CANCELLED]: (p) => `Appointment ${p.number ?? ""} on ${p.when ?? ""} was cancelled by the patient`,
    [NotificationEventCodes.APPOINTMENT_RESCHEDULED]: (p) => `The patient moved appointment ${p.number ?? ""} to ${p.when ?? ""}`,
    [NotificationEventCodes.CLINIC_REVIEW_NEW]: (p) => `A patient reviewed their visit ${p.number ?? ""}`,
    [NotificationEventCodes.APPOINTMENTS_TO_CLOSE]: (p) => `${p.count ?? ""} past appointments are still open: mark each completed or no-show`,
    [NotificationEventCodes.APPOINTMENT_AWAITING_CONFIRMATION]: (p) => `Appointment ${p.number ?? ""} on ${p.when ?? ""} still waits for your confirmation`,
    [NotificationEventCodes.APPOINTMENT_NOT_CONFIRMED]: (p) => `Appointment ${p.number ?? ""} on ${p.when ?? ""} was cancelled: nobody confirmed it in time`,
    [NotificationEventCodes.INQUIRY_NEW]: (p) => `New estimate request ${p.number ?? ""}`,
    [NotificationEventCodes.INQUIRY_ASSIGNED]: (p) => `Request ${p.number ?? ""} was assigned to you`,
    [NotificationEventCodes.INQUIRY_CONTACT_SHARED]: (p) => `The patient of request ${p.number ?? ""} shared their contact details`,
    [NotificationEventCodes.INQUIRY_MESSAGE]: (p) => `New patient message on request ${p.number ?? ""}`,
    [NotificationEventCodes.INQUIRY_FILES_ADDED]: (p) => `The patient added files to request ${p.number ?? ""}`,
    [NotificationEventCodes.INQUIRY_MEDICAL_HISTORY]: (p) => `The patient filled in the medical history for request ${p.number ?? ""}`,
    [NotificationEventCodes.INQUIRY_WITHDRAWN]: (p) => `Request ${p.number ?? ""} was withdrawn by the patient`,
    [NotificationEventCodes.INQUIRY_UNANSWERED]: (p) => `Request ${p.number ?? ""} is still unanswered`,
    [NotificationEventCodes.INQUIRY_CHOSE_ANOTHER_CLINIC]: (p) => `The patient of request ${p.number ?? ""} chose another clinic`,
    [NotificationEventCodes.PLAN_ACCEPTED]: (p) => `The patient accepted your quote on request ${p.number ?? ""}`,
    [NotificationEventCodes.DEPOSIT_PAID]: (p) => `The patient paid the deposit on request ${p.number ?? ""}`,
    [NotificationEventCodes.TRIP_DETAILS_ADDED]: (p) => `The patient added flight or hotel details on request ${p.number ?? ""}`,
};

/** An appointment's time on the clinic's clock, in the reader's language (DS-30). */
function formatWhen(startAt: string, timeZone: string, languageCode: string): string {
    return new Intl.DateTimeFormat(languageCode, {timeZone, dateStyle: "full", timeStyle: "short"}).format(new Date(startAt));
}

/**
 * Values for the code's translated message (`notificationTypes.json`, D117); `description` stays the English fallback.
 * The time is written in the receiver's own language, never in that of whoever caused the alert.
 */
function paramsOf(payload: Record<string, unknown>, languageCode: string): Record<string, string> {
    const when = typeof payload.startAt === "string" && typeof payload.timeZone === "string"
        ? formatWhen(payload.startAt, payload.timeZone, languageCode)
        : payload.when ? String(payload.when) : undefined;
    return {
        number: String(payload.number ?? ""),
        ...(when ? {when} : {}),
        ...(payload.count !== undefined ? {count: String(payload.count)} : {}),
    };
}

/** What the notification opens: the appointment or the estimate request (a list alert opens its list from its link). */
function contentOf(payload: Record<string, unknown>): Record<string, unknown> {
    if (!payload.appointmentId && !payload.inquiryId) return {};
    return payload.inquiryId
        ? {inquiryId: payload.inquiryId, number: payload.number}
        : {appointmentId: payload.appointmentId, number: payload.number};
}

function bindHandler(code: ClinicCode): void {
    notificationEventBus.on(code, async (event: NotificationEvent) => {
        const {receiverIds, payload} = event;
        for (const receiverId of receiverIds) {
            try {
                const receiver = await userService.findById(new ObjectId(receiverId), {}, undefined, "preferredLanguage");
                await createAndPushNotification(
                    {
                        receiver: new ObjectId(receiverId),
                        company: new ObjectId(payload.companyId as string),
                        code,
                        description: DESCRIPTIONS[code](payload),
                        params: paramsOf(payload, receiverLanguage(receiver)),
                        content: contentOf(payload),
                        importance: NotificationImportance.HIGH,
                        category: NotificationCategory.SYSTEM,
                    },
                    {languageCode: (payload.languageCode as string) ?? "en-US"},
                );
            } catch (error) {
                logger.err(`Failed to create ${code} notification for ${receiverId}:`, error);
            }
        }
    });
}

export function registerDentalClinicNotificationHandlers(): void {
    for (const code of Object.values(NotificationEventCodes)) bindHandler(code);
}
