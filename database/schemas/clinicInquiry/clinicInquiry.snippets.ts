import type {ClinicInquirySimple} from "armonia/src/modules/dentalClinic/dto/clinicInquiry.dto";
import type {IClinicInquiry} from "./clinicInquiry";
import {defineSnippet} from "@coreModule/database/utilities/snippet";

export const ClinicInquirySimpleSnippet = defineSnippet<IClinicInquiry, ClinicInquirySimple>()({
    keys: {
        _id: {},
        number: {},
        status: {},
        requestGroup: {},
        contactShared: {},
        // The mapper masks the last name until the patient shares their contact (treatmentPlanMapper).
        contact: {keys: {firstName: {}, lastName: {}}},
    },
});
