import {linkMedicalHistoryFormSchema} from "armonia/src/modules/dentalClinic/api/dentalClinic/public/patientPortal/patientPortal.form.validators";
import type {LinkMedicalHistoryFormType} from "armonia/src/modules/dentalClinic/api/dentalClinic/public/patientPortal/patientPortal.forms";
import {keepMedicalHistory} from "@dentalClinicModule/utilities/services/patientRecords";
import {buildMedicalHistory} from "@dentalClinicModule/utilities/services/inquiryLifecycle";
import {patientService} from "@dentalClinicModule/database/schemas/patient/patient.service";
import type {IPatient} from "@dentalClinicModule/database/schemas/patient/patient";
import {Router} from "express";
import {ObjectId} from "mongodb";
import authMW, {type NotAuthenticatedMWType} from "@coreModule/utilities/middlewares/authMW";
import {asyncHandler} from "@coreModule/utilities/middlewares/asyncHandler";
import {rateLimiter} from "@coreModule/utilities/middlewares/rateLimiter";
import {validateFormZod} from "@coreModule/utilities/middlewares/validateFormZod";
import {transactionHandler, type TransactionRequiredParams} from "@coreModule/utilities/middlewares/transactionUtils";
import publicChatCustomerMW, {type PublicChatCustomerMWType} from "@coreModule/utilities/middlewares/publicChatCustomerMW";
import {publicCustomerFor, requirePortalAccount} from "@coreModule/domain/publicChat/publicChatCustomer";
import {companyIdsWithModule} from "@coreModule/utilities/modules/companyModules";
import {asCrossTenant, withTenant} from "@coreModule/utilities/endpoints/tenantScope";
import {portalCompanyRefs} from "@coreModule/utilities/marketing/portalCompanies";
import {resolveCompanyByOrigin} from "@coreModule/utilities/marketing/resolveCompanyByOrigin";
import {isPortalApexOrigin} from "@coreModule/utilities/marketing/portalOrigin";
import {publicMediaUrl, publicMediaUrls} from "@coreModule/utilities/media/publicMediaUrl";
import {validateRecordAccessToken} from "@coreModule/utilities/security/recordAccessToken";
import {nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import {formatPostalAddress} from "@coreModule/utilities/helpers/postalAddress";
import type {ICompany} from "@coreModule/database/schemas/company/company";
import {apiValidationException} from "armonia/src/modules/core/helpers/exceptions";
import {
    bookAppointmentFormSchema,
    clinicReviewsFormSchema,
    clinicSlotsFormSchema,
    manageAppointmentFormSchema,
    manageReviewFormSchema,
    rescheduleManagedAppointmentFormSchema,
    type ClinicReviewsFormType,
} from "armonia/src/modules/dentalClinic/api/dentalClinic/public/clinicStorefront/clinicStorefront.form.validators";
import type {
    BookAppointmentFormType,
    ClinicSlotsFormType,
    ManageAppointmentFormType,
    ManageReviewFormType,
    RescheduleManagedAppointmentFormType,
} from "armonia/src/modules/dentalClinic/api/dentalClinic/public/clinicStorefront/clinicStorefront.forms";
import type {
    AppointmentBookingResponse,
    ClinicReviewsResponse,
    ManagedAppointmentResponse,
    MyAppointmentsResponse,
    ClinicSlotsResponse,
    ClinicStorefrontConfigResponse,
    ClinicStorefrontProfile,
    PublicAppointmentResponse,
    RescheduledAppointmentResponse,
    HistoryLinkResponse,
    HistoryLinkSavedResponse,
} from "armonia/src/modules/dentalClinic/api/dentalClinic/public/clinicStorefront/clinicStorefront.response.types";
import {APPOINTMENT_LINK_PURPOSE, PATIENT_HISTORY_LINK_PURPOSE} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/appointment/appointment.constants";
import type {IClinicConfig} from "@dentalClinicModule/database/schemas/clinicConfig/clinicConfig";
import {clinicConfigService} from "@dentalClinicModule/database/schemas/clinicConfig/clinicConfig.service";
import {type IAppointment} from "@dentalClinicModule/database/schemas/appointment/appointment";
import {appointmentToPublic} from "@dentalClinicModule/utilities/mappers/appointment/appointmentMapper.dto";
import {availableSlots, eligiblePractitioners} from "@dentalClinicModule/utilities/services/clinicAvailability";
import {createAppointment, loadBookingTargets} from "@dentalClinicModule/utilities/services/appointmentBooking";
import {cancelAppointment, rescheduleAppointment} from "@dentalClinicModule/utilities/services/appointmentLifecycle";
import {manageTokenFor, notifyClinicStaff, notifyPatient} from "@dentalClinicModule/utilities/services/appointmentNotify";
import {NotificationEventCodes} from "@dentalClinicModule/domain/notifications/notificationEventCodes";

import {appointmentService} from "@dentalClinicModule/database/schemas/appointment/appointment.service";
import {clinicLocationService} from "@dentalClinicModule/database/schemas/clinicLocation/clinicLocation.service";
import {clinicServiceService} from "@dentalClinicModule/database/schemas/clinicService/clinicService.service";
import {practitionerService} from "@dentalClinicModule/database/schemas/practitioner/practitioner.service";
import {clinicReviewService} from "@dentalClinicModule/database/schemas/clinicReview/clinicReview.service";
import {isReviewEligible} from "@dentalClinicModule/utilities/services/clinicReviews";
import {notHiddenByPlatform} from "@coreModule/database/plugins/platformHiddenPlugin";
export const basePath = "/api/dentalClinic/clinicStorefront";

const MY_APPOINTMENTS_MAX = 50;
export const router = Router();

type PublicParams<F> = NotAuthenticatedMWType & F;

/**
 * The tenant behind the site and its clinic settings. Booking needs public booking switched on;
 * the site itself is also up for a clinic that only takes estimate requests.
 */
async function storefrontContext(origin: string, languageCode: string, purpose: "booking" | "site" = "booking"): Promise<{company: ICompany; config: IClinicConfig}> {
    const company = await resolveCompanyByOrigin(origin, languageCode);
    const config = await clinicConfigService.findForCompany(company._id, {languageCode});
    const open = purpose === "site" ? config?.publicBookingEnabled || config?.inquiriesEnabled : config?.publicBookingEnabled;
    if (!config || !open) {
        throw apiValidationException("dental_clinic_not_configured", "", null, languageCode);
    }
    // On the portal, only clinics that opted in to being listed there.
    if (isPortalApexOrigin(origin) && !config.listedOnPortal) {
        throw apiValidationException("portal_company_not_listed", "", null, languageCode);
    }
    return {company, config};
}

/** The profile texts in the visitor's language, else the first language the clinic wrote. */
function storefrontProfile(config: IClinicConfig, languageCode: string): ClinicStorefrontProfile {
    const texts = config.profileTexts ?? [];
    const text = texts.find((row) => row.locale === languageCode) ?? texts[0];
    return {
        headline: text?.headline,
        description: text?.description,
        warrantyPolicy: text?.warrantyPolicy,
        travelInfo: text?.travelInfo,
        languagesSpoken: config.languagesSpoken ?? [],
        implantBrands: config.implantBrands ?? [],
        nearestAirport: config.nearestAirport,
        accreditations: (config.accreditations ?? []).map(({title, issuer, year}) => ({title, issuer, year})),
        gallery: publicMediaUrls(config.gallery),
        galleryVideos: publicMediaUrls(config.galleryVideos),
    };
}

/**
 * An appointment for its patient, with the currency populated for display, the location's phone, and Move offered only
 * while its treatment, location and dentist still take online bookings (the move is checked by the online rules).
 */
async function publicAppointment(appointment: IAppointment) {
    await appointment.populate({path: "currency", select: "name symbol abbreviation"});
    const company = nestedEntityToRef(appointment.company);
    const [service, location, practitioner] = await Promise.all([
        clinicServiceService.findOne({_id: nestedEntityToRef(appointment.service), company, deletedAt: null}, {}, undefined, "onlineBookable isActive"),
        clinicLocationService.findOne({_id: nestedEntityToRef(appointment.location), company, deletedAt: null}, {}, undefined, "phone isActive"),
        practitionerService.findOne({_id: nestedEntityToRef(appointment.practitioner), company, deletedAt: null}, {}, undefined, "isBookable isActive"),
    ]);
    const movable = !!service?.onlineBookable && !!service.isActive && !!location?.isActive && !!practitioner?.isBookable && !!practitioner.isActive;
    return appointmentToPublic(appointment, new Date(), {movable, locationPhone: location?.phone || undefined});
}

/** The appointment a guest link opens, if the link is still the current one. */
async function appointmentFromLink(token: string, company: ICompany, languageCode: string, session?: TransactionRequiredParams["session"]): Promise<IAppointment> {
    const payload = validateRecordAccessToken(token, APPOINTMENT_LINK_PURPOSE, languageCode);
    if (payload.companyId !== company._id.toString()) {
        throw apiValidationException("link_no_longer_valid", "", null, languageCode);
    }
    const appointment = await appointmentService.findOne({_id: new ObjectId(payload.recordId), company: company._id, deletedAt: null}, {session: session ?? undefined});
    if (!appointment || appointment.manageTokenVersion !== payload.version || appointment.anonymizedAt) {
        throw apiValidationException("link_no_longer_valid", "", null, languageCode);
    }
    return appointment;
}

router.post(
    "/config",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 60}),
    asyncHandler(async ({origin, languageCode}: NotAuthenticatedMWType): Promise<ClinicStorefrontConfigResponse> => {
        const {company, config} = await storefrontContext(origin, languageCode, "site");
        const [locations, services, practitioners, currency] = await Promise.all([
            clinicLocationService.find({company: company._id, isActive: true, deletedAt: null}, {}, [{path: "address.city", select: "name"}], undefined, {name: 1}),
            // A treatment the platform hid after a report is gone from the clinic's site (D191).
            clinicServiceService.find({company: company._id, isActive: true, isPublic: true, ...notHiddenByPlatform(), deletedAt: null}, {}, undefined, undefined, {sortOrder: 1, name: 1}),
            practitionerService.find({company: company._id, isActive: true, deletedAt: null}, {}, undefined, undefined, {sortOrder: 1, displayName: 1}),
            clinicConfigService.currencyOf(config, languageCode),
        ]);
        const bookableServiceIds = new Set(services.filter((service) => service.onlineBookable).map((service) => String(service._id)));
        return {
            data: {
                company: {
                    _id: company._id.toString(),
                    name: company.name,
                    logo: publicMediaUrl(company.logo),
                    email: company.email,
                    phoneNumber: company.phoneNumber,
                    website: company.website,
                },
                currency,
                publicBookingEnabled: config.publicBookingEnabled,
                inquiriesEnabled: config.inquiriesEnabled,
                profile: storefrontProfile(config, languageCode),
                guestBookingAllowed: config.guestBookingAllowed,
                requireStaffConfirmation: config.requireStaffConfirmation,
                patientNoteEnabled: config.patientNoteEnabled,
                minNoticeHours: config.minNoticeHours,
                maxAdvanceDays: config.maxAdvanceDays,
                cancellationDeadlineHours: config.cancellationDeadlineHours,
                rescheduleDeadlineHours: config.rescheduleDeadlineHours,
                privacyNoticeVersion: config.privacyNoticeVersion,
                privacyNoticeText: config.privacyNoticeText,
                locations: locations.map((location) => ({
                    _id: location._id.toString(),
                    name: location.name,
                    address: formatPostalAddress(location.address),
                    phone: location.phone,
                    email: location.email,
                    timezone: location.timezone,
                    openingHours: location.openingHours.map(({dayOfWeek, startTime, endTime}) => ({dayOfWeek, startTime, endTime})),
                })),
                services: services.map((service) => ({
                    _id: service._id.toString(),
                    name: service.name,
                    slug: service.slug,
                    category: service.category,
                    description: service.description,
                    images: publicMediaUrls(service.images),
                    videos: publicMediaUrls(service.videos),
                    durationMinutes: service.durationMinutes,
                    priceType: service.priceType,
                    price: service.priceType === "fixed" || service.priceType === "from" ? service.price : undefined,
                    perTooth: service.perTooth ?? false,
                })),
                practitioners: practitioners.map((practitioner) => ({
                    _id: practitioner._id.toString(),
                    displayName: practitioner.displayName,
                    title: practitioner.title,
                    role: practitioner.role,
                    bio: practitioner.bio,
                    photo: publicMediaUrl(practitioner.photo),
                    languages: practitioner.languages ?? [],
                    // Only what can be booked online: someone not bookable still shows on the team page.
                    services: practitioner.isBookable
                        ? practitioner.services.map((service) => String(nestedEntityToRef(service))).filter((id) => bookableServiceIds.has(id))
                        : [],
                    locations: practitioner.isBookable ? practitioner.locations.map((location) => String(nestedEntityToRef(location))) : [],
                })),
            },
        };
    }),
);

/** Free start times. Advisory: booking checks again under the practitioner's lock. */
router.post(
    "/slots",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 60}),
    validateFormZod(clinicSlotsFormSchema),
    asyncHandler(async (params: PublicParams<ClinicSlotsFormType>): Promise<ClinicSlotsResponse> => {
        const {origin, languageCode} = params;
        const {company, config} = await storefrontContext(origin, languageCode);
        const {service, location} = await loadBookingTargets(company._id, params, {languageCode, online: true});
        const practitioners = await eligiblePractitioners({
            companyId: company._id,
            serviceId: service._id,
            locationId: location._id,
            practitionerId: params.practitioner,
            online: true,
        });
        const moving = params.manageToken ? await appointmentFromLink(params.manageToken, company, languageCode) : undefined;
        const days = await availableSlots({
            companyId: company._id,
            rules: config,
            service,
            location,
            practitioners,
            fromDate: params.fromDate,
            days: params.days,
            now: new Date(),
            excludeAppointmentId: moving?._id,
        });
        return {data: {timezone: location.timezone, days}};
    }),
);

/**
 * Online booking. A signed-in patient (login token on the request) is linked to
 * the appointment; guests need the clinic to allow guest booking. Without a
 * practitioner, the clinic assigns whoever is free.
 */
router.post(
    "/book",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 10, failClosed: true}),
    transactionHandler(),
    validateFormZod(bookAppointmentFormSchema),
    publicChatCustomerMW(),
    asyncHandler(async (params: TransactionRequiredParams & PublicParams<BookAppointmentFormType> & PublicChatCustomerMWType): Promise<AppointmentBookingResponse> => {
        const {origin, languageCode, session, logger} = params;
        const {company, config} = await storefrontContext(origin, languageCode);
        const customer = await publicCustomerFor(params.customer, company, origin);
        if (!customer && !config.guestBookingAllowed) {
            throw apiValidationException("appointment_guest_booking_disabled", "", null, languageCode);
        }
        // A notice is accepted only when the clinic wrote one: ticking an empty one proves nothing (DS-29).
        const hasPrivacyNotice = !!config.privacyNoticeText?.trim();
        if (hasPrivacyNotice && !params.acceptPrivacy) {
            throw apiValidationException("appointment_privacy_not_accepted", "", null, languageCode);
        }

        const ctx = {session, logger, languageCode, auditUserId: customer?._id};
        const {service, location} = await loadBookingTargets(company._id, params, {languageCode, online: true, session});
        const {appointment, created} = await createAppointment(
            {
                companyId: company._id,
                config,
                service,
                location,
                practitionerId: params.practitioner,
                date: params.date,
                time: params.time,
                patient: params.patient,
                customerId: customer?._id,
                note: params.note,
                idempotencyKey: params.idempotencyKey,
                source: "online",
                consentAt: hasPrivacyNotice ? new Date() : undefined,
            },
            ctx,
        );
        if (created) {
            await notifyPatient(appointment.status === "pending" ? "requested" : "confirmed", appointment, ctx);
            await notifyClinicStaff(NotificationEventCodes.APPOINTMENT_NEW, appointment, ctx);
        }
        return {data: {appointment: await publicAppointment(appointment), manageToken: manageTokenFor(appointment)}};
    }),
);

/**
 * A portal account's appointments at every clinic that still has the module, latest first.
 * Each comes with the clinic's portal slug and a fresh manage token, so the existing
 * manage/cancel/reschedule endpoints serve it under `x-site-company`.
 */
router.post(
    "/mine",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 30}),
    publicChatCustomerMW(),
    asyncHandler(async (params: PublicParams<object> & PublicChatCustomerMWType): Promise<MyAppointmentsResponse> => {
        const {origin, languageCode} = params;
        const user = await requirePortalAccount(params.customer, origin, languageCode);
        const clinics = await companyIdsWithModule("dentalClinic");
        const appointments = await asCrossTenant("a portal customer's own appointments at every clinic", () => appointmentService.find({
            customer: user._id,
            deletedAt: null,
            anonymizedAt: null,
            company: {$in: clinics},
        }, {}, undefined, undefined, {startAt: -1}, MY_APPOINTMENTS_MAX));
        const companies = await portalCompanyRefs(appointments.map((appointment) => nestedEntityToRef(appointment.company)!));
        const data = await Promise.all(appointments.map(async (appointment) => ({
            // Each appointment's details are read as its own clinic's data.
            appointment: await withTenant(nestedEntityToRef(appointment.company)!, () => publicAppointment(appointment), "dentalClinic"),
            company: companies.get(String(nestedEntityToRef(appointment.company))) ?? {name: "", slug: ""},
            manageToken: manageTokenFor(appointment),
        })));
        return {data};
    }),
);

/**
 * POST /api/dentalClinic/clinicStorefront/reviews
 *
 * The clinic's published reviews on its site (D178): the average, how many, and the latest ones. Patients write them
 * from the emailed link after a completed appointment and they show at once; one the platform hid is left out (D191).
 */
router.post(
    "/reviews",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 60}),
    validateFormZod(clinicReviewsFormSchema),
    asyncHandler(async ({origin, languageCode, limit}: PublicParams<ClinicReviewsFormType>): Promise<ClinicReviewsResponse> => {
        const {company} = await storefrontContext(origin, languageCode, "site");
        const found = await clinicReviewService.publishedForCompany(company._id, limit ?? 10);
        return {
            data: {
                average: found.average,
                count: found.count,
                reviews: found.reviews.map((review) => ({
                    _id: review._id.toString(),
                    rating: review.rating,
                    ...(review.comment ? {comment: review.comment} : {}),
                    authorName: review.authorName,
                    createdAt: review.createdAt.toISOString(),
                })),
            },
        };
    }),
);

/** The guest "manage your appointment" page, and whether the patient may still write their review. */
router.post(
    "/manage",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 30, failClosed: true}),
    validateFormZod(manageAppointmentFormSchema),
    asyncHandler(async (params: PublicParams<ManageAppointmentFormType>): Promise<ManagedAppointmentResponse> => {
        const {origin, languageCode, token} = params;
        const company = await resolveCompanyByOrigin(origin, languageCode);
        const appointment = await appointmentFromLink(token, company, languageCode);
        const canReview = appointment.status === "completed"
            && !(await clinicReviewService.exists({company: company._id, appointment: appointment._id, deletedAt: null}))
            && await isReviewEligible(company._id, appointment);
        return {data: await publicAppointment(appointment), canReview};
    }),
);

/** The patient's one review of a completed appointment (D178); it shows at once (D191). */
router.post(
    "/manage/review",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 5, failClosed: true}),
    transactionHandler(),
    validateFormZod(manageReviewFormSchema),
    asyncHandler(async (params: TransactionRequiredParams & PublicParams<ManageReviewFormType>): Promise<{data: {saved: true}}> => {
        const {origin, languageCode, token, session, logger} = params;
        const company = await resolveCompanyByOrigin(origin, languageCode);
        const appointment = await appointmentFromLink(token, company, languageCode, session);
        if (!(await isReviewEligible(company._id, appointment, session))) {
            throw apiValidationException("clinic_review_not_eligible", "", null, languageCode);
        }
        await clinicReviewService.writeForAppointment(
            company._id,
            appointment,
            {rating: params.rating, comment: params.comment},
            // Written by the patient: their portal account when the booking has one, as at booking.
            {session, logger, languageCode, auditUserId: nestedEntityToRef(appointment.customer)},
        );
        // Reviews show at once (D178), so the clinic hears of each one (DS-44).
        await notifyClinicStaff(NotificationEventCodes.CLINIC_REVIEW_NEW, appointment, {session, languageCode});
        return {data: {saved: true}};
    }),
);

/** The folder an emailed questionnaire link opens, if it is still the newest, unused one (TD-B295). */
async function patientFromHistoryLink(token: string, company: ICompany, languageCode: string, session?: TransactionRequiredParams["session"]): Promise<IPatient> {
    const payload = validateRecordAccessToken(token, PATIENT_HISTORY_LINK_PURPOSE, languageCode);
    if (payload.companyId !== company._id.toString()) throw apiValidationException("link_no_longer_valid", "", null, languageCode);
    const patient = await patientService.findOne({_id: new ObjectId(payload.recordId), company: company._id, deletedAt: null}, {session: session ?? undefined});
    if (!patient || (patient.historyLinkVersion ?? 0) !== payload.version) throw apiValidationException("link_no_longer_valid", "", null, languageCode);
    return patient;
}

/** Opens the emailed questionnaire: whom it is for, and nothing they answered before (health data stays behind login). */
router.post(
    "/medicalHistory/open",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 30, failClosed: true}),
    validateFormZod(manageAppointmentFormSchema),
    asyncHandler(async (params: PublicParams<ManageAppointmentFormType>): Promise<HistoryLinkResponse> => {
        const {origin, languageCode, token} = params;
        const company = await resolveCompanyByOrigin(origin, languageCode);
        const patient = await patientFromHistoryLink(token, company, languageCode);
        return {data: {firstName: patient.firstName, clinicName: company.name}};
    }),
);

/** The questionnaire sent from the emailed link: saved to the folder, and the link stops working (TD-B295). */
router.post(
    "/medicalHistory",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 10, failClosed: true}),
    transactionHandler(),
    validateFormZod(linkMedicalHistoryFormSchema),
    asyncHandler(async (params: TransactionRequiredParams & PublicParams<LinkMedicalHistoryFormType>): Promise<HistoryLinkSavedResponse> => {
        const {origin, languageCode, token, session, logger} = params;
        const company = await resolveCompanyByOrigin(origin, languageCode);
        const patient = await patientFromHistoryLink(token, company, languageCode, session);
        // The link is spent with the same save that keeps the answers: one history entry, not two.
        patient.historyLinkVersion = (patient.historyLinkVersion ?? 0) + 1;
        await keepMedicalHistory(patient, buildMedicalHistory(params, new Date(), languageCode), {session, logger, languageCode});
        if (patient.isModified()) await patient.save({session});
        return {data: {saved: true}};
    }),
);

/** Guest cancellation before the deadline. The link stops working afterwards. */
router.post(
    "/manage/cancel",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 10, failClosed: true}),
    transactionHandler(),
    validateFormZod(manageAppointmentFormSchema),
    asyncHandler(async (params: TransactionRequiredParams & PublicParams<ManageAppointmentFormType>): Promise<PublicAppointmentResponse> => {
        const {origin, languageCode, token, session, logger} = params;
        const company = await resolveCompanyByOrigin(origin, languageCode);
        const appointment = await appointmentFromLink(token, company, languageCode, session);
        // "Cancelled by: patient" says it; no reason code is stored for staff to read (DS-15).
        await cancelAppointment(appointment, {by: "patient"}, {session, logger, languageCode});
        return {data: await publicAppointment(appointment)};
    }),
);

/** Guest move to another free time with the same practitioner; answers with the new link. */
router.post(
    "/manage/reschedule",
    authMW("public"),
    rateLimiter({windowMs: 60000, max: 10, failClosed: true}),
    transactionHandler(),
    validateFormZod(rescheduleManagedAppointmentFormSchema),
    asyncHandler(async (params: TransactionRequiredParams & PublicParams<RescheduleManagedAppointmentFormType>): Promise<RescheduledAppointmentResponse> => {
        const {origin, languageCode, token, session, logger} = params;
        const {company} = await storefrontContext(origin, languageCode);
        const appointment = await appointmentFromLink(token, company, languageCode, session);
        await rescheduleAppointment(appointment, {by: "patient", date: params.date, time: params.time}, {session, logger, languageCode});
        return {data: {appointment: await publicAppointment(appointment), manageToken: manageTokenFor(appointment)}};
    }),
);
