import {createCrudRouter} from "@coreModule/api/crudRouterFactory";
import {buildCreateDataFromSchemaDef, buildUpdateDataFromSchemaDef} from "@coreModule/api/buildUpdateDataFromSchemaDef";
import {restoreUnlessKeyTaken} from "@coreModule/api/restoreUnlessKeyTaken";
import {mediaUploadMW} from "@coreModule/utilities/middlewares/mediaUploadMW";
import {apiValidationException} from "armonia/src/modules/core/helpers/exceptions";
import {ClinicServiceSchemaDef} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/clinicService/clinicService.schema-def";
import {createClinicServiceFormSchema} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/clinicService/createClinicService.form.validator";
import {editClinicServiceFormSchema} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/clinicService/editClinicService.form.validator";
import ClinicService from "@dentalClinicModule/database/schemas/clinicService/clinicService";
import {clinicServiceService} from "@dentalClinicModule/database/schemas/clinicService/clinicService.service";
import {clinicServiceToDTO, clinicServicesToDTO} from "@dentalClinicModule/utilities/mappers/clinicService/clinicServiceMapper.dto";
import {clinicServicesToSelect} from "@dentalClinicModule/utilities/mappers/clinicService/clinicServiceMapper.select";
import {ClinicServiceActions} from "@dentalClinicModule/database/schemas/clinicService/clinicService.actions";
import {clinicConfigService} from "@dentalClinicModule/database/schemas/clinicConfig/clinicConfig.service";
import type {IClinicService} from "@dentalClinicModule/database/schemas/clinicService/clinicService";
import type {ObjectId} from "mongodb";
import {assertNoUpcomingAppointments} from "@dentalClinicModule/utilities/services/upcomingAppointments";

const mediaUpload = mediaUploadMW({
    fields: {images: 8, videos: 3},
    fieldMimeTypes: {
        images: ["image/jpeg", "image/png", "image/webp"],
        videos: ["video/mp4", "video/webm", "video/quicktime"],
    },
    maxFileSize: 250 * 1024 * 1024,
});

/** A shown price needs an amount; the Zod contract can't compare fields. */
function assertPrice(data: {priceType?: string; price?: number}, existing: {priceType?: string; price?: number} | undefined, languageCode: string): void {
    const priceType = data.priceType ?? existing?.priceType;
    const price = data.price ?? existing?.price;
    if ((priceType === "fixed" || priceType === "from") && price === undefined) {
        throw apiValidationException("clinic_service_price_required", "", null, languageCode);
    }
}

export const basePath = "/api/dentalClinic/clinicService";

/** Treatments with the clinic currency their prices are in (none yet when the clinic settings were never opened). */
async function withClinicCurrency(docs: IClinicService[], companyId: ObjectId, languageCode: string) {
    const config = await clinicConfigService.findForCompany(companyId, {languageCode});
    const currency = config ? await clinicConfigService.currencyOf(config, languageCode) : undefined;
    return clinicServicesToDTO(docs).map((service) => (currency ? {...service, currency} : service));
}

export const {router} = createCrudRouter({
    collectionName: "clinicservices",
    model: ClinicService,
    service: clinicServiceService,
    entityName: "ClinicService",
    createSchema: createClinicServiceFormSchema,
    editSchema: editClinicServiceFormSchema,
    toDTO: clinicServiceToDTO,
    toDTOArray: clinicServicesToDTO,
    toSelect: clinicServicesToSelect,
    selectProjection: "_id name durationMinutes",
    defaultSort: {sortOrder: 1, name: 1},
    extraSelectFilter: () => ({isActive: true}),
    actions: ClinicServiceActions,
    enrichList: (docs, params) => withClinicCurrency(docs, params.company._id, params.languageCode),
    enrichSingle: async (doc, params: any) => (await withClinicCurrency([doc], params.company._id, params.languageCode))[0],
    enrichUpdate: async (doc, params: any) => (await withClinicCurrency([doc], params.company._id, params.languageCode))[0],
    createMiddleware: [mediaUpload],
    editMiddleware: [mediaUpload],
    buildCreateData: (params: any) => {
        assertPrice(params, undefined, params.languageCode);
        return buildCreateDataFromSchemaDef(ClinicServiceSchemaDef)(params);
    },
    buildUpdateData: (params: any, writeFields) => buildUpdateDataFromSchemaDef(ClinicServiceSchemaDef)(params, writeFields),
    afterUpdate: async (params: any, existing) => {
        assertPrice(params, existing, params.languageCode);
        // Switching it off would strand patients still to come (DS-35).
        if (params.isActive === false && existing.isActive) {
            await assertNoUpcomingAppointments({service: existing._id}, "clinic_service_has_future_appointments", {companyId: params.company._id, session: params.session, languageCode: params.languageCode});
        }
    },
    overrideRestoreHandler: restoreUnlessKeyTaken({
        model: ClinicService,
        service: clinicServiceService,
        entityName: "ClinicService",
        keys: ["slug"],
        errorCode: "clinic_service_slug_taken",
    }),
});
