import type {ObjectId} from "mongodb";
import {nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import {defaultRoleSuffix} from "@coreModule/database/schemas/role/role.defaults";
import {roleService} from "@coreModule/database/schemas/role/role.service";
import {userService} from "@coreModule/database/schemas/user/user.service";
import {escapeRegex} from "@coreModule/utilities/helpers";
import {dentalClinicDefaultRoles} from "@dentalClinicModule/database/schemas/role/dentalClinic.role.defaults";

const CLINIC_ADMIN = dentalClinicDefaultRoles.find((role) => role.slug === "clinic_admin");
const CLINIC_ADMIN_SUFFIX = CLINIC_ADMIN ? defaultRoleSuffix(CLINIC_ADMIN) : undefined;

/**
 * Who hears about a new booking or estimate request: the people the clinic listed in its settings, else its admins (the
 * company's admin roles and the Clinic Admin role), so a new clinic that never set the list is not left unaware of its
 * patients (DT-11, DS-18).
 */
export async function clinicAlertReceivers(companyId: ObjectId, configured: readonly unknown[] = []): Promise<string[]> {
    const listed = configured.map((user) => String(nestedEntityToRef(user)));
    if (listed.length) return listed;
    const roles = await roleService.find({company: companyId, $or: [{isAdmin: true}, ...(CLINIC_ADMIN_SUFFIX ? [{slug: {$regex: `${escapeRegex(CLINIC_ADMIN_SUFFIX)}$`}}] : [])]}, {}, undefined, "_id");
    if (!roles.length) return [];
    const admins = await userService.find(
        {roles: {$elemMatch: {company: companyId, active: "active", roles: {$in: roles.map((role) => role._id)}}}},
        {}, undefined, "_id",
    );
    return admins.map((user) => user._id.toString());
}
