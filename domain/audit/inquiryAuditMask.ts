import type {AuditTimelineMask, AuditTimelineMaskDefinition} from "@coreModule/domain/audit/auditTimelineMasks";

/**
 * While a portal patient has not shared their contact (or accepted a quote), the clinic sees only their first name and
 * an initial (D200, DT-01): the request's history must not show more. It leaves out the contact, the account and who
 * created or last changed the request, and names the patient "Patient" wherever they acted. Includes the request's
 * own event list, whose entries carry the patient's account.
 */
export function inquiryAuditMask(record: Record<string, unknown>): AuditTimelineMask | null {
    if (record.contactShared === true || !record.account) return null;
    return {
        hiddenFields: ["contact", "account", "createdBy", "updatedBy", "timeline"],
        hiddenActorIds: [String(record.account)],
        hiddenActorLabel: {"en-US": "Patient", "de-CH": "Patient", "fr-FR": "Patient", "it-IT": "Paziente", "sq-AL": "Pacienti"},
    };
}

export const dentalClinicAuditTimelineMasks: AuditTimelineMaskDefinition[] = [
    {collectionName: "clinicinquiries", fields: ["contactShared", "account"], maskFor: ({record}) => inquiryAuditMask(record)},
];
