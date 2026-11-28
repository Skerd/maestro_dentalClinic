import * as crypto from "crypto";
import {ObjectId} from "mongodb";
import {apiValidationException} from "armonia/src/modules/core/helpers/exceptions";
import {PATIENT_LANGUAGES, type PatientLanguage, type PatientSource} from "armonia/src/modules/dentalClinic/constants";
import Patient, {type IPatient} from "@dentalClinicModule/database/schemas/patient/patient";
import {patientService} from "@dentalClinicModule/database/schemas/patient/patient.service";
import {copyMedicalHistory, type IMedicalHistory} from "@dentalClinicModule/database/schemas/shared/medicalHistory";
import type {ClinicCtx} from "./appointmentBooking";

import {companyService} from "@coreModule/database/schemas/company/company.service";
import {roleService} from "@coreModule/database/schemas/role/role.service";
import {userService} from "@coreModule/database/schemas/user/user.service";
/** Case-insensitive match on names, so "rossi" and "Rossi" are the same person. */
const NAME_COLLATION = {locale: "en", strength: 2};

export function patientNumber(now: Date = new Date()): string {
    const datePart = now.toISOString().slice(0, 10).replace(/-/g, "");
    return `PT-${datePart}-${crypto.randomBytes(3).toString("hex")}`.toUpperCase();
}

/** The request's language when the platform ships it, else English. */
export function patientLanguageFor(languageCode: string | undefined): PatientLanguage {
    return PATIENT_LANGUAGES.find((language) => language === languageCode) ?? "en-US";
}

export type PatientContact = {firstName: string; lastName: string; email?: string; phone?: string; whatsapp?: string; country?: ObjectId};

/**
 * The clinic's folder for this person, created on first contact. A signed-in account
 * always maps to the same folder, and becomes a member of the clinic with the Patient role.
 * Without an account, the same email and full name do: a parent booking for a child under
 * their own email gets the child its own folder.
 */
export async function findOrCreatePatient(
    input: {companyId: ObjectId; accountId?: ObjectId; contact: PatientContact; source: PatientSource; preferredLanguage?: PatientLanguage; now?: Date},
    ctx: ClinicCtx,
): Promise<IPatient> {
    const {companyId, accountId, contact, source} = input;
    const live = {company: companyId, deletedAt: null};

    if (accountId) {
        const byAccount = await patientService.findOne({...live, account: accountId}, {session: ctx.session});
        if (byAccount) {
            await ensurePatientMembership(companyId, accountId, ctx);
            return byAccount;
        }
    }
    // Without an email there is nothing safe to match a stranger on: a new folder is opened.
    const email = contact.email?.trim().toLowerCase();
    const byContact = email && await patientService.findOneByName({
        ...live,
        email,
        firstName: contact.firstName.trim(),
        lastName: contact.lastName.trim(),
        // A folder already tied to another account belongs to someone else.
        ...(accountId ? {account: {$in: [null, accountId]}} : {}),
    }, NAME_COLLATION, ctx.session);
    if (byContact) {
        if (accountId && !byContact.account) {
            await patientService.updateByIdOrThrow(byContact._id, {account: accountId}, ctx);
            byContact.set("account", accountId);
        }
        if (accountId) await ensurePatientMembership(companyId, accountId, ctx);
        return byContact;
    }

    const created = await patientService.create(
        {
            company: companyId,
            number: patientNumber(input.now),
            firstName: contact.firstName.trim(),
            lastName: contact.lastName.trim(),
            ...(email ? {email} : {}),
            ...(contact.phone?.trim() ? {phone: contact.phone.trim()} : {}),
            ...(contact.whatsapp?.trim() ? {whatsapp: contact.whatsapp.trim()} : {}),
            ...(contact.country ? {address: {country: contact.country}} : {}),
            preferredLanguage: input.preferredLanguage ?? patientLanguageFor(ctx.languageCode),
            source,
            tags: [],
            ...(accountId ? {account: accountId} : {}),
        },
        {session: ctx.session, logger: ctx.logger, languageCode: ctx.languageCode, auditUserId: ctx.auditUserId},
    );
    if (accountId) await ensurePatientMembership(companyId, accountId, ctx);
    return created;
}

/**
 * Ties an account to the clinic's folder that its claimed guest appointments opened (P23.9), by the rule a signed-in
 * booking matches a folder with: the account's email and full name. An account that already has a folder here keeps
 * it (one folder per account per clinic), and a folder tied to another account is never taken. Once tied, the account
 * becomes a member of the clinic, as after a signed-in booking.
 */
export async function linkClaimedFolder(
    input: {companyId: ObjectId; accountId: ObjectId; folderIds: ObjectId[]; email: string; firstName: string; lastName: string},
    ctx: ClinicCtx,
): Promise<void> {
    const {companyId, accountId} = input;
    const live = {company: companyId, deletedAt: null};
    if (await patientService.exists({...live, account: accountId}, {session: ctx.session})) return;
    const folder = await patientService.findOneByName({
        ...live,
        _id: {$in: input.folderIds},
        account: null,
        email: input.email,
        firstName: input.firstName.trim(),
        lastName: input.lastName.trim(),
    }, NAME_COLLATION, ctx.session);
    if (!folder) return;
    await patientService.updateByIdOrThrow(folder._id, {account: accountId}, ctx);
    await ensurePatientMembership(companyId, accountId, ctx);
}

/**
 * Makes the account a member of the clinic with its signup role (Web Client), once it is tied to
 * a patient folder there: a customer, so it stays off the staff lists and pickers. Someone
 * already in the company (any role) is left as they are.
 */
export async function ensurePatientMembership(companyId: ObjectId, accountId: ObjectId, ctx: ClinicCtx): Promise<void> {
    const company = await companyService.findById(companyId, {session: ctx.session});
    if (!company) return;
    let role = await roleService.findOne({company: companyId, isSignupDefault: true}, {session: ctx.session}, undefined, "_id");
    if (!role) {
        await company.createDefaultRoles(ctx.logger, ctx.session);
        role = await roleService.findOne({company: companyId, isSignupDefault: true}, {session: ctx.session}, undefined, "_id");
    }
    if (!role) return;
    await userService.updateOne({_id: accountId, "roles.company": {$ne: companyId}}, {
            $addToSet: {companies: companyId},
            $push: {
                roles: {
                    _id: new ObjectId(),
                    active: "active",
                    unsuccessfulLogins: 0,
                    lockedOutUntil: null,
                    lastLogin: null,
                    rolesCount: 1,
                    roles: [role._id],
                    company: companyId,
                },
            },
        }, {session: ctx.session});
}

/**
 * The account staff tie a booking to: only someone already in the clinic (the form lists its members). A staff booking
 * never makes a stranger's portal account a member of the clinic (DS-01).
 */
export async function loadClinicCustomerOrThrow(companyId: ObjectId, userId: string, ctx: ClinicCtx): Promise<ObjectId> {
    const accountId = ObjectId.isValid(userId) ? new ObjectId(userId) : undefined;
    if (!accountId || !(await userService.exists({_id: accountId, "roles.company": companyId}, {session: ctx.session}))) {
        throw apiValidationException("appointment_customer_not_found", "", null, ctx.languageCode);
    }
    return accountId;
}

/** A folder picked by staff: it must be this clinic's and not deleted. */
export async function loadPatientOrThrow(companyId: ObjectId, patientId: string, ctx: ClinicCtx): Promise<IPatient> {
    if (!ObjectId.isValid(patientId)) throw apiValidationException("patient_not_found", "", null, ctx.languageCode);
    const patient = await patientService.findOne({_id: new ObjectId(patientId), company: companyId, deletedAt: null}, {session: ctx.session});
    if (!patient) throw apiValidationException("patient_not_found", "", null, ctx.languageCode);
    return patient;
}

/** Keeps the patient's latest questionnaire in their folder; an older one never replaces a newer one. */
export async function keepMedicalHistory(patient: IPatient, history: IMedicalHistory | undefined, ctx: ClinicCtx): Promise<void> {
    if (!history) return;
    if (patient.medicalHistory && patient.medicalHistory.submittedAt >= history.submittedAt) return;
    patient.set("medicalHistory", copyMedicalHistory(history));
    await patient.save({session: ctx.session});
}
