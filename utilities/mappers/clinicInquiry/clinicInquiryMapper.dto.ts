import {INQUIRY_RELEASED_STATUSES} from "armonia/src/modules/dentalClinic/constants";
import type {IClinicInquiry} from "@dentalClinicModule/database/schemas/clinicInquiry/clinicInquiry";
import type {ClinicInquiry} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/clinicInquiry/clinicInquiry.dto";
import type {CountrySimple} from "armonia/src/modules/core/dto/country.dto";
import type {CurrencySimple} from "armonia/src/modules/core/dto/currency.dto";
import type {SimpleBlankUser} from "armonia/src/modules/core/dto/user.dto";
import type {PatientSimple} from "armonia/src/modules/dentalClinic/dto/patient.dto";
import {dateToISOString, mapMedia, mapSnippet, nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import {CountrySimpleSnippet} from "@coreModule/database/schemas/country/country.snippets";
import {CurrencySimpleSnippet} from "@coreModule/database/schemas/currency/currency.snippets";
import {SimpleBlankUserSnippet} from "@coreModule/database/schemas/user/user.snippets";
import {PatientSimpleSnippet} from "@dentalClinicModule/database/schemas/patient/patient.snippets";
import {medicalHistoryToDTO} from "@dentalClinicModule/utilities/mappers/medicalHistory/medicalHistoryMapper.dto";
import {mapLifeCycleToDTO, mapOwnershipToDTO, mapSoftDeleteToDTO} from "@coreModule/utilities/mappers/plugin/pluginMappers.dto";

const optionalIso = (date: Date | undefined) => (date ? dateToISOString(date) : undefined);

/**
 * The patient's contact as the clinic may see it: until a portal patient shares their details,
 * only the first name, the initial of the last name, the country and the language.
 */
function contactToDTO(inquiry: IClinicInquiry): ClinicInquiry["contact"] {
    const {firstName, lastName, email, phone, whatsapp, country, preferredLanguage} = inquiry.contact;
    const mappedCountry = mapSnippet<CountrySimple>()(country, CountrySimpleSnippet);
    if (!inquiry.contactShared) {
        return {firstName, lastName: lastName ? `${lastName.charAt(0)}.` : undefined, country: mappedCountry, preferredLanguage};
    }
    return {firstName, lastName, email, phone, whatsapp, country: mappedCountry, preferredLanguage};
}

/** "Nina Weber" → "Nina W.", the way the last name is masked. */
function maskedName(name: string): string {
    const [first = "", ...rest] = name.trim().split(/\s+/);
    return [first, ...rest.map((part) => `${part.charAt(0)}.`)].join(" ");
}

/** The questionnaire is signed with the full name, which the mask must hide like the contact (DT-02). */
function medicalHistoryForClinic(inquiry: IClinicInquiry): ClinicInquiry["medicalHistory"] {
    const history = medicalHistoryToDTO(inquiry.medicalHistory);
    return history && !inquiry.contactShared ? {...history, signedName: maskedName(history.signedName)} : history;
}

/** A portal request is created by the patient's own account, whose full name the mask must hide too. */
function ownershipToDTO(inquiry: IClinicInquiry): ReturnType<typeof mapOwnershipToDTO> {
    const {createdBy, ...ownership} = mapOwnershipToDTO(inquiry);
    const accountId = nestedEntityToRef(inquiry.account);
    const byPatient = !!createdBy && !!accountId && createdBy._id === accountId.toString();
    return byPatient && !inquiry.contactShared ? ownership : {...ownership, ...(createdBy ? {createdBy} : {})};
}

export function clinicInquiryToDTO(inquiry: IClinicInquiry): ClinicInquiry {
    return {
        _id: inquiry._id.toString(),
        number: inquiry.number,
        status: inquiry.status,
        source: inquiry.source,
        contact: contactToDTO(inquiry),
        contactShared: inquiry.contactShared,
        fromPatientAccount: !!inquiry.account,
        treatmentsWanted: [...(inquiry.treatmentsWanted ?? [])],
        description: inquiry.description,
        travelFrom: inquiry.travelFrom,
        travelTo: inquiry.travelTo,
        budget: inquiry.budget,
        budgetCurrency: mapSnippet<CurrencySimple>()(inquiry.budgetCurrency, CurrencySimpleSnippet),
        // A clinic that gave the files back does not keep their names either (DT-35).
        files: inquiry.files?.length && !INQUIRY_RELEASED_STATUSES.includes(inquiry.status) ? inquiry.files.map(mapMedia).filter((media) => media !== undefined) : undefined,
        // Subdocuments are copied field by field: spreading one would copy Mongoose's internal state.
        infoRequests: (inquiry.infoRequests ?? []).map(({kind, note, requestedAt, fulfilledAt}) => ({
            kind,
            note,
            requestedAt: dateToISOString(requestedAt),
            fulfilledAt: optionalIso(fulfilledAt),
        })),
        medicalHistory: medicalHistoryForClinic(inquiry),
        assignedTo: mapSnippet<SimpleBlankUser>()(inquiry.assignedTo, SimpleBlankUserSnippet),
        patient: mapSnippet<PatientSimple>()(inquiry.patient, PatientSimpleSnippet),
        firstResponseAt: optionalIso(inquiry.firstResponseAt),
        lastMessageAt: optionalIso(inquiry.lastMessageAt),
        unreadForClinic: inquiry.unreadForClinic ?? 0,
        closedAt: optionalIso(inquiry.closedAt),
        closeReason: inquiry.closeReason,
        timeline: (inquiry.timeline ?? []).map(({event, at, note}) => ({event, at: dateToISOString(at), note})),
        ...mapSoftDeleteToDTO(inquiry),
        ...ownershipToDTO(inquiry),
        ...mapLifeCycleToDTO(inquiry),
    };
}

export function clinicInquiriesToDTO(inquiries: IClinicInquiry[]): ClinicInquiry[] {
    return inquiries.map(clinicInquiryToDTO);
}
