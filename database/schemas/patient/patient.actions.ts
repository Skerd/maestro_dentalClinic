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
}
