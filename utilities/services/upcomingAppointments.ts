import type {ClientSession} from "mongoose";
import type {ObjectId} from "mongodb";
import {apiValidationException} from "armonia/src/modules/core/helpers/exceptions";
import {addLocalDays, localToUtc} from "@coreModule/utilities/time/timeWindows";
import {appointmentService} from "@dentalClinicModule/database/schemas/appointment/appointment.service";
import type {IClinicLocation} from "@dentalClinicModule/database/schemas/clinicLocation/clinicLocation";
import {blockingAppointmentFilter} from "./clinicAvailability";

/** At most this many booking numbers are named in the error. */
const SHOWN = 5;

type GuardCtx = {companyId: ObjectId; session?: ClientSession; languageCode: string};

/**
 * Refuses a settings change that would strand bookings still to come (pending or confirmed): switching a location or
 * treatment off, taking one away from a dentist, or closing a location on a booked day (DS-35, DS-36, DS-37). Those
 * appointments vanished from the day view and could not even be moved; staff move or cancel them first. The error
 * names the first few bookings.
 */
export async function assertNoUpcomingAppointments(
    scope: Record<string, unknown>,
    errorCode: string,
    ctx: GuardCtx,
    window: {start?: Date; end?: Date} = {},
): Promise<void> {
    const upcoming = await appointmentService.find({
        company: ctx.companyId,
        ...scope,
        startAt: {$gt: window.start ?? new Date(), ...(window.end ? {$lt: window.end} : {})},
        ...blockingAppointmentFilter(),
    }, {session: ctx.session}, undefined, "number", {startAt: 1}, SHOWN);
    if (upcoming.length) {
        throw apiValidationException(errorCode, "", null, ctx.languageCode, [upcoming.map((appointment) => appointment.number).join(", ")]);
    }
}

/** The location's newly added closure days must have no bookings (in the location's own timezone). */
export async function assertClosuresFree(
    location: Pick<IClinicLocation, "_id" | "timezone" | "closures">,
    closures: {date: string}[] | undefined,
    ctx: GuardCtx,
): Promise<void> {
    const before = new Set((location.closures ?? []).map((closure) => closure.date));
    for (const {date} of closures ?? []) {
        if (before.has(date)) continue;
        const start = localToUtc(date, "00:00", location.timezone);
        const end = localToUtc(addLocalDays(date, 1), "00:00", location.timezone);
        if (!start || !end) continue;
        await assertNoUpcomingAppointments({location: location._id}, "clinic_location_closure_has_appointments", ctx, {start: maxDate(start, new Date()), end});
    }
}

const maxDate = (a: Date, b: Date) => (a > b ? a : b);
