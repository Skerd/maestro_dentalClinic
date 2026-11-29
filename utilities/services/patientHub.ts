/**
 * The patient folder as a hub (UX-03): the patient's appointments, quotes, trips and requests on their sheet,
 * with the next visit and what is still owed. Each list is read the way its own list route reads it: only when
 * the caller's role can read that model, with the caller's field grants, and appointments within a linked
 * dentist's own scope.
 */

import type {ObjectId} from "mongodb";
import {readableListFetch} from "@coreModule/database/security/readableListFetch";
import type {UserContext} from "@coreModule/utilities/types/types";
import {fromMinor, sumMinor, toMinor} from "armonia/src/modules/core/helpers/money";
import type {Patient} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/patient/patient.dto";
import {APPOINTMENT_BLOCKING_STATUSES} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/appointment/appointment.constants";
import Appointment from "@dentalClinicModule/database/schemas/appointment/appointment";
import {appointmentService} from "@dentalClinicModule/database/schemas/appointment/appointment.service";
import ClinicInquiry from "@dentalClinicModule/database/schemas/clinicInquiry/clinicInquiry";
import {clinicInquiryService} from "@dentalClinicModule/database/schemas/clinicInquiry/clinicInquiry.service";
import PatientTrip from "@dentalClinicModule/database/schemas/patientTrip/patientTrip";
import {patientTripService} from "@dentalClinicModule/database/schemas/patientTrip/patientTrip.service";
import TreatmentPlan from "@dentalClinicModule/database/schemas/treatmentPlan/treatmentPlan";
import {treatmentPlanService} from "@dentalClinicModule/database/schemas/treatmentPlan/treatmentPlan.service";
import {appointmentsToDTO} from "@dentalClinicModule/utilities/mappers/appointment/appointmentMapper.dto";
import {clinicInquiriesToDTO} from "@dentalClinicModule/utilities/mappers/clinicInquiry/clinicInquiryMapper.dto";
import {patientTripsToDTO} from "@dentalClinicModule/utilities/mappers/patientTrip/patientTripMapper.dto";
import {treatmentPlansToDTO} from "@dentalClinicModule/utilities/mappers/treatmentPlan/treatmentPlanMapper.dto";
import {appointmentScopeFilter} from "@dentalClinicModule/utilities/services/clinicAccess";

/** The newest records of each kind; the full history stays on each list page. */
const HUB_LIMIT = 20;

type HubCtx = {companyId: ObjectId; actionUserCtx: UserContext; languageCode: string; now?: Date};
export type PatientHub = Pick<Patient, "appointments" | "plans" | "trips" | "inquiries" | "nextVisitAt" | "balanceDue" | "balanceCurrency">;

export async function patientHub(patientId: ObjectId, ctx: HubCtx): Promise<PatientHub> {
    const now = ctx.now ?? new Date();
    const base = {company: ctx.companyId, deletedAt: null};
    const appointmentsFetch = readableListFetch(Appointment, ctx);
    const plansFetch = readableListFetch(TreatmentPlan, ctx);
    const tripsFetch = readableListFetch(PatientTrip, ctx);
    const inquiriesFetch = readableListFetch(ClinicInquiry, ctx);

    const [appointments, plans, trips, inquiries] = await Promise.all([
        appointmentsFetch
            ? appointmentScopeFilter(ctx.companyId, ctx.actionUserCtx).then((scope) => appointmentService.find(
                {...base, ...scope, patientRecord: patientId}, {}, appointmentsFetch.populate, appointmentsFetch.select, {startAt: -1}, HUB_LIMIT,
            ))
            : null,
        plansFetch ? treatmentPlanService.find({...base, patient: patientId}, {}, plansFetch.populate, plansFetch.select, {createdAt: -1}, HUB_LIMIT) : null,
        tripsFetch ? patientTripService.find({...base, patient: patientId}, {}, tripsFetch.populate, tripsFetch.select, {arrivalAt: -1}, HUB_LIMIT) : null,
        inquiriesFetch ? clinicInquiryService.find({...base, patient: patientId}, {}, inquiriesFetch.populate, inquiriesFetch.select, {createdAt: -1}, HUB_LIMIT) : null,
    ]);

    const hub: PatientHub = {};
    if (appointments) {
        hub.appointments = appointmentsToDTO(appointments);
        const next = appointments
            .filter((appointment) => appointment.startAt > now && APPOINTMENT_BLOCKING_STATUSES.includes(appointment.status))
            .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())[0];
        if (next) hub.nextVisitAt = next.startAt.toISOString();
    }
    if (plans) {
        hub.plans = treatmentPlansToDTO(plans);
        // Every quote is in the clinic's one currency; the balance is what accepted quotes still owe.
        const accepted = hub.plans.filter((plan) => plan.status === "accepted" && plan.amountDue);
        const currency = accepted[0]?.currency;
        if (currency) {
            const decimals = currency.decimalPlaces ?? undefined;
            hub.balanceDue = Number(fromMinor(sumMinor(accepted.map((plan) => toMinor(plan.amountDue ?? 0, decimals))), decimals));
            hub.balanceCurrency = currency;
        }
    }
    if (trips) hub.trips = patientTripsToDTO(trips);
    if (inquiries) hub.inquiries = clinicInquiriesToDTO(inquiries);
    return hub;
}

/**
 * What a folder card shows at a glance (TD-F176): each patient's next visit and how many quotes wait for their answer.
 * Read like the hub: only when the caller may read appointments or quotes, and appointments in a linked dentist's scope.
 */
export async function patientListFacts(patientIds: ObjectId[], ctx: HubCtx): Promise<Map<string, Pick<Patient, "nextVisitAt" | "openQuotes">>> {
    const facts = new Map<string, Pick<Patient, "nextVisitAt" | "openQuotes">>();
    if (!patientIds.length) return facts;
    const now = ctx.now ?? new Date();
    const fact = (id: unknown) => {
        const key = String(id);
        if (!facts.has(key)) facts.set(key, {});
        return facts.get(key)!;
    };
    const [visits, quotes] = await Promise.all([
        readableListFetch(Appointment, ctx)
            ? appointmentScopeFilter(ctx.companyId, ctx.actionUserCtx).then((scope) => Appointment.aggregate<{_id: ObjectId; next: Date}>([
                {$match: {company: ctx.companyId, deletedAt: null, ...scope, patientRecord: {$in: patientIds}, startAt: {$gt: now}, status: {$in: [...APPOINTMENT_BLOCKING_STATUSES]}}},
                {$group: {_id: "$patientRecord", next: {$min: "$startAt"}}},
            ]))
            : [],
        readableListFetch(TreatmentPlan, ctx)
            ? TreatmentPlan.aggregate<{_id: ObjectId; count: number}>([
                {$match: {company: ctx.companyId, deletedAt: null, patient: {$in: patientIds}, status: "sent"}},
                {$group: {_id: "$patient", count: {$sum: 1}}},
            ])
            : [],
    ]);
    for (const visit of visits) fact(visit._id).nextVisitAt = visit.next.toISOString();
    for (const quote of quotes) fact(quote._id).openQuotes = quote.count;
    return facts;
}
