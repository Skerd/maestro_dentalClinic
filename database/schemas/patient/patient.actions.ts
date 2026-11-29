import {ObjectId} from "mongodb";
import {action} from "@coreModule/api/actionDecorator";
import {getModelCollectedData} from "@coreModule/database/collections";
import SchemaGuard from "@coreModule/database/security/schemaGuard";
import type {TransactionRequiredParams} from "@coreModule/utilities/middlewares/transactionUtils";
import {apiValidationException} from "armonia/src/modules/core/helpers/exceptions";
import {deskMedicalHistoryFormSchema} from "armonia/src/modules/dentalClinic/api/dentalClinic/public/patientPortal/patientPortal.form.validators";
import type {DeskMedicalHistoryFormType} from "armonia/src/modules/dentalClinic/api/dentalClinic/public/patientPortal/patientPortal.forms";
import type {Patient as PatientDto} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/patient/patient.dto";
import Patient from "./patient";
import {patientService} from "./patient.service";
import {buildMedicalHistory} from "@dentalClinicModule/utilities/services/inquiryLifecycle";
import {patientToDTO} from "@dentalClinicModule/utilities/mappers/patient/patientMapper.dto";
import {validateSingleForm} from "armonia/src/modules/core/utilities/zod/shared.validator";
import {PATIENT_HISTORY_LINK_PURPOSE} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/appointment/appointment.constants";
import {generateRecordAccessToken} from "@coreModule/utilities/security/recordAccessToken";
import {companySiteUrl} from "@coreModule/utilities/marketing/portalCompanies";
import {companyService} from "@coreModule/database/schemas/company/company.service";
import {runAfterCommit} from "@coreModule/utilities/middlewares/transactionUtils";
import {dispatchPatientInquiryEmail} from "@dentalClinicModule/utilities/emails/patientEmailDispatch";
import {inquiryEmailEventType} from "@dentalClinicModule/kafka/kafkaProducer";

type ActionParams<F> = TransactionRequiredParams & F;

export class PatientActions {
    /**
     * The questionnaire filled in with the patient at the desk and signed with their name (LV-06): a walk-in has no
     * request to send it from. Only someone who may read medical histories records one.
     */
    @action({auth: "private", transaction: true, rateLimit: {windowMs: 60000, max: 20}, schema: deskMedicalHistoryFormSchema})
    async recordMedicalHistory(params: ActionParams<DeskMedicalHistoryFormType>): Promise<PatientDto> {
        const {company, session, languageCode, actionUserCtx} = params;
        const readFields = SchemaGuard.sanitizeFields(Patient, getModelCollectedData("patients").readFields!, "read", actionUserCtx, languageCode);
        if (!readFields.medicalHistory) throw apiValidationException("user_permissions_not_sufficient", "", null, languageCode);
        const patient = ObjectId.isValid(params._id)
            ? await patientService.findOne({_id: new ObjectId(params._id), company: company._id, deletedAt: null}, {session})
            : null;
        if (!patient) throw apiValidationException("patient_not_found", "", null, languageCode);
        patient.set("medicalHistory", buildMedicalHistory(params, new Date(), languageCode));
        await patient.save({session});
        return patientToDTO(patient);
    }

    /**
     * Emails the patient a link to fill in the medical history from home (TD-B295): for a walk-in with no portal
     * account. The link opens the questionnaire on the clinic's site, works once, and a newer link replaces it. Sending
     * reveals no health data, so the front desk may do it.
     */
    @action({auth: "private", transaction: true, rateLimit: {windowMs: 60000, max: 10}, schema: validateSingleForm})
    async sendMedicalHistoryLink(params: ActionParams<{_id: string}>): Promise<PatientDto> {
        const {company, session, languageCode, actionUserCtx} = params;
        const patient = ObjectId.isValid(params._id)
            ? await patientService.findOne({_id: new ObjectId(params._id), company: company._id, deletedAt: null}, {session})
            : null;
        if (!patient) throw apiValidationException("patient_not_found", "", null, languageCode);
        if (!patient.email) throw apiValidationException("patient_history_link_no_email", "", null, languageCode);
        patient.historyLinkVersion = (patient.historyLinkVersion ?? 0) + 1;
        patient.$locals.auditUserId = new ObjectId(actionUserCtx.userId);
        await patient.save({session});

        const token = generateRecordAccessToken({purpose: PATIENT_HISTORY_LINK_PURPOSE, companyId: company._id, recordId: patient._id, version: patient.historyLinkVersion});
        const site = await companyService.findById(company._id, {session}, undefined, "name siteSlug");
        const email = patient.email;
        await runAfterCommit(session, async () => {
            await dispatchPatientInquiryEmail({
                eventType: inquiryEmailEventType("historyRequested"),
                timestamp: Date.now(),
                companyId: String(company._id),
                recordId: patient._id.toString(),
                kind: "historyRequested",
                senderCompanyId: String(company._id),
                companyName: site?.name ?? "",
                languageCode: patient.preferredLanguage,
                email,
                fullName: `${patient.firstName} ${patient.lastName}`.trim(),
                caseUrl: companySiteUrl({_id: company._id, siteSlug: site?.siteSlug}, `/dentists/medical-history?token=${encodeURIComponent(token)}`),
            });
        });
        return patientToDTO(patient);
    }
}
