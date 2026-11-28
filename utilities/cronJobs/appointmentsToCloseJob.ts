/**
 * Visits over but still open (DS-19): staff get one alert a day while any wait to be marked completed or no-show,
 * linking to the "To close" list. Nothing is closed for them, so a missed visit is never recorded as treated.
 */

import type {ObjectId} from "mongodb";
import {CONSTANTS} from "@coreModule/environment";
import {getLogger, type serverLogger} from "@coreModule/loggers/serverLog";
import {APPOINTMENT_BLOCKING_STATUSES} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/appointment/appointment.constants";
import {appointmentService} from "@dentalClinicModule/database/schemas/appointment/appointment.service";
import {NotificationEventCodes} from "@dentalClinicModule/domain/notifications/notificationEventCodes";
import {notifyClinicStaffOfCount} from "@dentalClinicModule/utilities/services/appointmentNotify";

export async function runAppointmentsToCloseAlert(company: ObjectId, parentLogger?: serverLogger, clock: {now?: Date} = {}): Promise<number> {
    const logger = getLogger("appointments_to_close", parentLogger);
    const now = clock.now ?? new Date();
    const count = await appointmentService.count({company, deletedAt: null, endAt: {$lte: now}, status: {$in: [...APPOINTMENT_BLOCKING_STATUSES]}});
    if (count) await notifyClinicStaffOfCount(NotificationEventCodes.APPOINTMENTS_TO_CLOSE, company, count, {languageCode: CONSTANTS.DEFAULT_LANGUAGE ?? "en-US"});
    logger.finish(`Past appointments still open: ${count}`);
    return count;
}
