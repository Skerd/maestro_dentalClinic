/**
 * Online booking requests nobody confirms (DS-18). Two hours after it came in, staff are reminded once; when its start
 * is two hours away and it still waits, it is cancelled, the patient gets the cancellation email (so they do not come)
 * and staff are told. Runs with the appointment reminders, every 15 minutes.
 */

import type {ObjectId} from "mongodb";
import {CONSTANTS} from "@coreModule/environment";
import {getLogger, type serverLogger} from "@coreModule/loggers/serverLog";
import {runInTransaction} from "@coreModule/utilities/middlewares/runInTransaction";
import {appointmentService} from "@dentalClinicModule/database/schemas/appointment/appointment.service";
import {NotificationEventCodes} from "@dentalClinicModule/domain/notifications/notificationEventCodes";
import {cancelAppointment} from "@dentalClinicModule/utilities/services/appointmentLifecycle";
import {notifyClinicStaff} from "@dentalClinicModule/utilities/services/appointmentNotify";

const HOUR = 3600 * 1000;
/** A request this old gets one reminder to staff. */
const REMIND_AFTER = 2 * HOUR;
/** A request still waiting this close to its start is cancelled. */
const CANCEL_BEFORE_START = 2 * HOUR;
const BATCH_SIZE = 200;

export async function runPendingAppointmentFollowUp(company: ObjectId, parentLogger?: serverLogger, clock: {now?: Date} = {}): Promise<void> {
    const logger = getLogger("pending_appointments", parentLogger);
    // Staff alerts keep the platform language; the patient's email goes out in theirs.
    const languageCode = CONSTANTS.DEFAULT_LANGUAGE ?? "en-US";
    const now = clock.now ?? new Date();
    logger.start("Following up on unconfirmed booking requests...");

    let cancelled = 0;
    const late = await appointmentService.find({company, status: "pending", deletedAt: null, startAt: {$lte: new Date(now.getTime() + CANCEL_BEFORE_START)}}, {}, undefined, "_id", undefined, BATCH_SIZE);
    for (const {_id} of late) {
        try {
            const done = await runInTransaction(logger, async (session) => {
                // Re-read inside the transaction: staff may have confirmed it meanwhile.
                const appointment = await appointmentService.findOne({_id, status: "pending"}, {session});
                if (!appointment) return false;
                await cancelAppointment(appointment, {by: "staff", now}, {session, logger, languageCode});
                await notifyClinicStaff(NotificationEventCodes.APPOINTMENT_NOT_CONFIRMED, appointment, {session, languageCode});
                return true;
            });
            if (done) cancelled += 1;
        } catch (error) {
            logger.err(`Failed to cancel unconfirmed appointment ${_id}`, error);
        }
    }

    let reminded = 0;
    const waiting = await appointmentService.find({
        company,
        status: "pending",
        deletedAt: null,
        createdAt: {$lte: new Date(now.getTime() - REMIND_AFTER)},
        "timeline.event": {$ne: "confirmation_reminded"},
    }, {}, undefined, undefined, undefined, BATCH_SIZE);
    for (const appointment of waiting) {
        // Claim it: only the run that adds the event alerts.
        const claimed = await appointmentService.updateOne(
            {_id: appointment._id, "timeline.event": {$ne: "confirmation_reminded"}},
            {$push: {timeline: {event: "confirmation_reminded", at: now}}},
        );
        if (!claimed.modifiedCount) continue;
        await notifyClinicStaff(NotificationEventCodes.APPOINTMENT_AWAITING_CONFIRMATION, appointment, {languageCode});
        reminded += 1;
    }
    logger.finish(`Unconfirmed requests: ${reminded} reminded, ${cancelled} cancelled`);
}
