import {createCrudRouter} from "@coreModule/api/crudRouterFactory";
import {buildCreateDataFromSchemaDef, buildUpdateDataFromSchemaDef} from "@coreModule/api/buildUpdateDataFromSchemaDef";
import {PatientSchemaDef} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/patient/patient.schema-def";
import {createPatientFormSchema} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/patient/createPatient.form.validator";
import {editPatientFormSchema} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/patient/editPatient.form.validator";
import Patient from "@dentalClinicModule/database/schemas/patient/patient";
import {patientService} from "@dentalClinicModule/database/schemas/patient/patient.service";
import {patientToDTO, patientsToDTO} from "@dentalClinicModule/utilities/mappers/patient/patientMapper.dto";
import {patientsToSelect} from "@dentalClinicModule/utilities/mappers/patient/patientMapper.select";
import {patientNumber} from "@dentalClinicModule/utilities/services/patientRecords";
import {patientHub, patientListFacts} from "@dentalClinicModule/utilities/services/patientHub";
import {PatientActions} from "@dentalClinicModule/database/schemas/patient/patient.actions";

export const basePath = "/api/dentalClinic/patient";

export const {router} = createCrudRouter({
    collectionName: "patients",
    model: Patient,
    service: patientService,
    entityName: "Patient",
    createSchema: createPatientFormSchema,
    editSchema: editPatientFormSchema,
    toDTO: patientToDTO,
    toDTOArray: patientsToDTO,
    toSelect: patientsToSelect,
    selectSearchField: "lastName",
    // A caller gives a first name, a phone number or a folder number as often as a last name (DS-06).
    selectSearchFields: ["firstName", "lastName", "phone", "email", "number"],
    selectProjection: "_id number firstName lastName phone",
    defaultSort: {lastName: 1, firstName: 1},
    actions: PatientActions,
    // Each card shows the next visit and the quotes waiting for an answer (TD-F176).
    enrichList: async (docs, {company, actionUserCtx, languageCode}: any) => {
        const facts = await patientListFacts(docs.map((doc) => doc._id), {companyId: company._id, actionUserCtx, languageCode});
        return docs.map((doc) => ({...patientToDTO(doc), ...facts.get(String(doc._id))}));
    },
    /** The sheet is the patient's hub: their appointments, quotes, trips and requests, and what they still owe. */
    enrichSingle: async (doc, {company, actionUserCtx, languageCode}: any) => ({
        ...patientToDTO(doc),
        ...(await patientHub(doc._id, {companyId: company._id, actionUserCtx, languageCode})),
    }),
    buildCreateData: (params: any) => ({
        ...buildCreateDataFromSchemaDef(PatientSchemaDef)(params),
        number: patientNumber(),
    }),
    buildUpdateData: (params: any, writeFields) => buildUpdateDataFromSchemaDef(PatientSchemaDef)(params, writeFields),
});
