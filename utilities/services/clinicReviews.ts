import type {ClientSession} from "mongoose";
import type {ObjectId} from "mongodb";
import {nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import {roleService} from "@coreModule/database/schemas/role/role.service";
import {userService} from "@coreModule/database/schemas/user/user.service";
import type {IAppointment} from "@dentalClinicModule/database/schemas/appointment/appointment";

/**
 * Whether anyone working at the clinic (any role but the customers' sign-up role) has this account or this email.
 */
async function isClinicStaff(companyId: ObjectId, who: {accountId?: ObjectId; email: string}, session?: ClientSession): Promise<boolean> {
    const customerRole = await roleService.findOne({company: companyId, isSignupDefault: true}, {session}, undefined, "_id");
    const staffMembership = {company: companyId, roles: {$elemMatch: {$ne: customerRole?._id ?? null}}};
    const sameUser = [{username: who.email}, ...(who.accountId ? [{_id: who.accountId}] : [])];
    return userService.exists({$or: sameUser, roles: {$elemMatch: staffMembership}}, {session});
}

/**
 * Who may review a completed visit (D202, DS-02): a patient who booked it online, or whose booking is tied to a portal
 * account with a verified email. Never a visit whose email or account belongs to someone working at the clinic, so a
 * clinic cannot book a made-up patient and review itself.
 */
export async function isReviewEligible(
    companyId: ObjectId,
    appointment: Pick<IAppointment, "source" | "customer" | "patient">,
    session?: ClientSession,
): Promise<boolean> {
    const accountId = nestedEntityToRef(appointment.customer);
    const account = accountId ? await userService.findById(accountId, {session}, undefined, "emailVerifiedAt") : null;
    if (appointment.source !== "online" && !account?.emailVerifiedAt) return false;
    return !(await isClinicStaff(companyId, {accountId, email: appointment.patient.email}, session));
}
