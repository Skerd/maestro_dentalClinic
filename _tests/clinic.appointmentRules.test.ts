import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {connectTestDatabase, disconnectTestDatabase} from "@coreModule/_tests/testDatabase";

import {ObjectId} from "mongodb";
import request from "supertest";

vi.mock("@coreModule/utilities/middlewares/authMW", async () =>
    (await import("@coreModule/_tests/httpHarness")).authMWStub);
// No Redis in tests; the public routes' limiter fails closed without it.
vi.mock("@coreModule/utilities/middlewares/rateLimiter", () => ({
    rateLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
const {originCompany} = vi.hoisted(() => ({originCompany: {current: null as {_id: {toString(): string}; name?: string} | null}}));
vi.mock("@coreModule/utilities/marketing/resolveCompanyByOrigin", async () => {
    // Records the tenant like the real resolver (D16).
    const {setRequestTenant} = await import("@coreModule/utilities/endpoints/tenantScope");
    return {
        resolveCompanyByOrigin: async () => {
            if (originCompany.current) setRequestTenant(originCompany.current._id.toString());
            return originCompany.current;
        },
    };
});
const {mail} = vi.hoisted(() => ({mail: {sent: [] as {kind: string}[]}}));
vi.mock("@dentalClinicModule/utilities/emails/sendPatientMail", () => ({
    sendPatientMail: vi.fn(async (message: {kind: string}) => {
        mail.sent.push(message);
    }),
    patientSmsText: () => "",
}));

// Staff alerts are captured where they leave the module.
const {alerts} = vi.hoisted(() => ({alerts: [] as {code: string; payload: Record<string, unknown>}[]}));
vi.mock("@coreModule/domain/notifications/notificationEventBus", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@coreModule/domain/notifications/notificationEventBus")>()),
    emitNotificationEvent: (code: string, args: {payload: Record<string, unknown>}) => {
        alerts.push({code, payload: args.payload});
    },
}));

import {allPermissionTags, appFor, callerHeader, type TestCaller} from "@coreModule/_tests/httpHarness";
import Company from "@coreModule/database/schemas/company/company";
import Role from "@coreModule/database/schemas/role/role";
import User from "@coreModule/database/schemas/user/user";
import Currency from "@coreModule/database/schemas/currency/currency";
import {addLocalDays, localDateOf} from "@coreModule/utilities/time/timeWindows";
import {withTenant} from "@coreModule/utilities/endpoints/tenantScope";
import * as appointmentRoute from "@dentalClinicModule/api/dentalClinic/private/appointment";
import * as clinicDayRoute from "@dentalClinicModule/api/dentalClinic/private/clinicDay";
import * as myAppointmentRoute from "@dentalClinicModule/api/dentalClinic/private/myAppointment";
import * as scheduleExceptionRoute from "@dentalClinicModule/api/dentalClinic/private/scheduleException";
import * as storefrontRoute from "@dentalClinicModule/api/dentalClinic/public/clinicStorefront";
import * as locationRoute from "@dentalClinicModule/api/dentalClinic/private/clinicLocation";
import * as serviceRoute from "@dentalClinicModule/api/dentalClinic/private/clinicService";
import * as practitionerRoute from "@dentalClinicModule/api/dentalClinic/private/practitioner";
import * as configRoute from "@dentalClinicModule/api/dentalClinic/private/clinicConfig";
import * as patientRoute from "@dentalClinicModule/api/dentalClinic/private/patient";
import {generateRecordAccessToken} from "@coreModule/utilities/security/recordAccessToken";
import {MEDICAL_HISTORY_QUESTIONS} from "armonia/src/modules/dentalClinic/constants";
import {runPendingAppointmentFollowUp} from "@dentalClinicModule/utilities/cronJobs/pendingAppointmentJob";
import {runAppointmentsToCloseAlert} from "@dentalClinicModule/utilities/cronJobs/appointmentsToCloseJob";
import ClinicConfig from "@dentalClinicModule/database/schemas/clinicConfig/clinicConfig";
import ClinicLocation from "@dentalClinicModule/database/schemas/clinicLocation/clinicLocation";
import ClinicService from "@dentalClinicModule/database/schemas/clinicService/clinicService";
import Practitioner from "@dentalClinicModule/database/schemas/practitioner/practitioner";
import ScheduleException from "@dentalClinicModule/database/schemas/scheduleException/scheduleException";
import Appointment from "@dentalClinicModule/database/schemas/appointment/appointment";
import Patient from "@dentalClinicModule/database/schemas/patient/patient";

const companyId = new ObjectId();
const otherCompanyId = new ObjectId();
/** The tests act on this company's data, as its requests and jobs do (D16). */
const asCompany = <T>(fn: () => PromiseLike<T>): Promise<T> => withTenant(companyId, fn);
const app = appFor([appointmentRoute, clinicDayRoute, myAppointmentRoute, scheduleExceptionRoute, storefrontRoute, locationRoute, serviceRoute, practitionerRoute, configRoute, patientRoute].map((route) => ({...route, module: "dentalClinic"})));

const ZURICH = "Europe/Zurich";
const HOUR = 3600 * 1000;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
/** The first `dayOfWeek` at least `minDays` after today at the clinic, so the dates never fall into the past. */
function localDateAhead(minDays: number, dayOfWeek: number): string {
    let date = addLocalDays(localDateOf(new Date(), ZURICH), minDays);
    while (weekday(date) !== dayOfWeek) date = addLocalDays(date, 1);
    return date;
}
/** The next Sunday the clocks go forward in Zurich (last Sunday of March, 02:00 → 03:00). */
function nextSpringForward(): string {
    const today = localDateOf(new Date(), ZURICH);
    for (let year = Number(today.slice(0, 4)); ; year++) {
        let date = `${year}-03-31`;
        while (weekday(date) !== 0) date = addLocalDays(date, -1);
        if (date > addLocalDays(today, 1)) return date;
    }
}
/** A Wednesday a month ahead; Zurich is on UTC+1 or UTC+2, so times are checked through the API's own instants. */
const DATE = localDateAhead(30, 3);

let admin: TestCaller;
let outsider: TestCaller;
let patientCaller: TestCaller;
let otherPatientCaller: TestCaller;
let locationId: string;
let serviceId: string;
let anaId: string;
let benId: string;

const patient = {firstName: "Ada", lastName: "Lovelace", email: "ada@example.com", phone: "+41 79 000 00 00"};
const key = () => `key-${new ObjectId().toString()}`;
const book = (body: Record<string, unknown> = {}) => request(app).post("/api/dentalClinic/clinicStorefront/book").set(callerHeader(admin)).send({
    service: serviceId, location: locationId, practitioner: anaId, date: DATE, time: "09:00", patient, acceptPrivacy: true, idempotencyKey: key(), ...body,
});
const staffBook = (body: Record<string, unknown> = {}) => request(app).put("/api/dentalClinic/appointment").set(callerHeader(admin)).send({
    service: serviceId, location: locationId, practitioner: anaId, date: DATE, time: "09:00", patient, idempotencyKey: key(), ...body,
});
const slots = (body: Record<string, unknown> = {}) => request(app).post("/api/dentalClinic/clinicStorefront/slots").set(callerHeader(admin))
    .send({service: serviceId, location: locationId, practitioner: anaId, fromDate: DATE, days: 1, ...body});
const slotTimes = (response: request.Response, day = 0): string[] => response.body.data.days[day].slots.map((slot: {time: string}) => slot.time);
const action = (name: string, body: Record<string, unknown>, caller: TestCaller = admin) =>
    request(app).post(`/api/dentalClinic/appointment/${name}`).set(callerHeader(caller)).send(body);
const manage = (path: string, body: Record<string, unknown>) =>
    request(app).post(`/api/dentalClinic/clinicStorefront/manage${path}`).set(callerHeader(admin)).send(body);
const timeOff = (body: Record<string, unknown>) => request(app).put("/api/dentalClinic/scheduleException").set(callerHeader(admin)).send(body);
/** The UTC instant the clinic's API gives a local start, read back from a slot listing. */
async function instantOf(date: string, time: string): Promise<string> {
    const listed = await slots({fromDate: date, practitioner: undefined});
    const slot = listed.body.data.days[0].slots.find((entry: {time: string}) => entry.time === time);
    return slot.startAt;
}

beforeAll(async () => {
    await connectTestDatabase();
    await Promise.all([Appointment, Practitioner, ClinicConfig, Patient, ScheduleException].map((model) => model.init()));
    const permissions = allPermissionTags([Appointment, ScheduleException, ClinicLocation, ClinicService, Practitioner, ClinicConfig, Patient]);
    admin = {userId: new ObjectId().toString(), companyId: companyId.toString(), isAdmin: true, permissions};
    outsider = {...admin, companyId: otherCompanyId.toString()};
    // A signed-in patient: the signup role has no collection permission, only their own appointments.
    patientCaller = {userId: new ObjectId().toString(), companyId: companyId.toString(), isAdmin: false, permissions: []};
    otherPatientCaller = {userId: new ObjectId().toString(), companyId: companyId.toString(), isAdmin: false, permissions: []};
    originCompany.current = {_id: companyId, name: "Smile Clinic"};
    await Company.collection.insertOne({_id: companyId, name: "Smile Clinic", vat: "VAT-1"});
    // The clinic's sign-up role, as every company has from its creation: without it a signed-in patient's first booking
    // builds the whole default role set, about ten seconds (TD-T19).
    await Role.collection.insertOne({name: "Patient", slug: "patient_smile_clinic", company: companyId, isSignupDefault: true, isAdmin: false, permissions: []});
}, 120000);

afterAll(async () => {
    await disconnectTestDatabase();
});

beforeEach(() => asCompany(async () => {
    // Raw collection deletes: the soft-delete plugin would only mark the rows deleted
    await Promise.all([ClinicConfig, ClinicLocation, ClinicService, Practitioner, ScheduleException, Appointment, Patient, Currency]
        .map((model) => model.collection.deleteMany({})));
    mail.sent = [];
    alerts.length = 0;
    const currency = await Currency.create({name: "Swiss franc", symbol: "CHF", abbreviation: "CHF", decimalPlaces: 2, company: companyId});
    await ClinicConfig.create({
        company: companyId, currency: currency._id, publicBookingEnabled: true, slotIntervalMinutes: 30, minNoticeHours: 0, maxAdvanceDays: 365,
        cancellationDeadlineHours: 24, rescheduleDeadlineHours: 12, noShowGraceMinutes: 15,
    });
    const location = await ClinicLocation.create({
        company: companyId,
        name: "Zurich Centre",
        timezone: ZURICH,
        openingHours: EVERY_DAY.map((dayOfWeek) => ({dayOfWeek, startTime: "08:00", endTime: "18:00"})),
    });
    const service = await ClinicService.create({
        company: companyId, name: "Check-up", slug: "check-up", durationMinutes: 30, bufferAfterMinutes: 15, priceType: "fixed", price: 120,
    });
    const schedule = EVERY_DAY.map((dayOfWeek) => ({location: location._id, dayOfWeek, startTime: "08:00", endTime: "12:00"}));
    const ana = await Practitioner.create({company: companyId, displayName: "Dr. Ana", role: "dentist", services: [service._id], locations: [location._id], schedule});
    const ben = await Practitioner.create({company: companyId, displayName: "Dr. Ben", role: "dentist", services: [service._id], locations: [location._id], schedule});
    locationId = location._id.toString();
    serviceId = service._id.toString();
    anaId = ana._id.toString();
    benId = ben._id.toString();
}));

describe("local dates and times at the clinic (GLB-09)", {timeout: 60000}, () => {
    it("reads a booking's date and time on the location's clock, across the change to summer time", () => asCompany(async () => {
        const sunday = nextSpringForward();
        const saturday = addLocalDays(sunday, -1);
        const listed = await slots({fromDate: saturday, days: 3});
        const firstSlots = listed.body.data.days.map((day: {date: string; slots: {time: string; startAt: string}[]}) => [day.date, day.slots[0].time, day.slots[0].startAt.slice(11)]);
        // 08:00 in Zurich is 07:00 UTC in winter and 06:00 UTC from the Sunday the clocks go forward.
        expect(firstSlots).toEqual([
            [saturday, "08:00", "07:00:00.000Z"],
            [sunday, "08:00", "06:00:00.000Z"],
            [addLocalDays(sunday, 1), "08:00", "06:00:00.000Z"],
        ]);
    }));

    it("refuses a time that does not exist on the clock, and a calendar date that does not exist", () => asCompany(async () => {
        // 02:30 is skipped on the morning the clocks go forward.
        expect((await book({date: nextSpringForward(), time: "02:30"})).body.error_code).toBe("appointment_invalid_time");
        expect((await book({date: `${DATE.slice(0, 4)}-02-30`})).body.error_code).toBe("appointment_invalid_time");
        // Not a local date or a time of day at all (24:00 ends a window, it does not start a visit):
        // refused by the contract before any rule runs.
        expect((await book({date: "09/06/2027"})).status).toBe(400);
        expect((await book({time: "9:00"})).status).toBe(400);
        expect((await book({time: "24:00"})).status).toBe(400);
        expect(await Appointment.countDocuments({})).toBe(0);
    }));

    it("stores the treatment's instant, so the patient's 09:00 is the clinic's 09:00", () => asCompany(async () => {
        const nine = await instantOf(DATE, "09:00");
        const booked = await book();
        expect(booked.status).toBe(200);
        const stored = await Appointment.findById(booked.body.data.appointment._id);
        expect(stored!.startAt.toISOString()).toBe(nine);
        expect(localDateOf(stored!.startAt, ZURICH)).toBe(DATE);
        expect(stored!.snapshot.timezone).toBe(ZURICH);
    }));
});

describe("when online booking is open", {timeout: 60000}, () => {
    it("keeps the clinic's minimum notice and how far ahead patients may book", () => asCompany(async () => {
        await ClinicConfig.updateOne({company: companyId}, {$set: {minNoticeHours: 48, maxAdvanceDays: 60}});
        const tomorrow = addLocalDays(localDateOf(new Date(), ZURICH), 1);
        expect((await book({date: tomorrow, time: "11:00"})).body.error_code).toBe("appointment_too_soon");
        expect((await book({date: addLocalDays(localDateOf(new Date(), ZURICH), 62)})).body.error_code).toBe("appointment_too_far_ahead");
        // Staff are not bound by the online notice, but cannot book in the past.
        expect((await staffBook({date: "2020-01-08"})).body.error_code).toBe("appointment_in_past");
    }));

    it("refuses a dentist who does not do the treatment there", () => asCompany(async () => {
        await Practitioner.updateOne({_id: new ObjectId(benId)}, {$set: {services: []}});
        expect((await book({practitioner: benId})).body.error_code).toBe("appointment_practitioner_not_eligible");
        // Nor can a booking name another company's dentist.
        expect((await book({practitioner: new ObjectId().toString()})).body.error_code).toBe("appointment_practitioner_not_eligible");
    }));
});

describe("time off and closures", {timeout: 60000}, () => {
    it("takes a dentist's time off out of their free times; 'anyone' goes to a colleague", () => asCompany(async () => {
        const nine = await instantOf(DATE, "09:00");
        const ten = await instantOf(DATE, "10:00");
        expect((await timeOff({practitioner: anaId, startAt: nine, endAt: ten})).status).toBe(200);

        // 08:30 would run its clean-up into the time off.
        expect(slotTimes(await slots())).toEqual(["08:00", "10:00", "10:30", "11:00", "11:30"]);
        expect((await book()).body.error_code).toBe("appointment_slot_unavailable");
        const anyone = await book({practitioner: undefined});
        expect(anyone.body.data.appointment.practitionerName).toBe("Dr. Ben");
    }));

    it("blocks every dentist when the whole location is closed for a while", () => asCompany(async () => {
        const lastSlot = await instantOf(DATE, "11:30");
        const noon = new Date(new Date(lastSlot).getTime() + HOUR / 2).toISOString();
        expect((await timeOff({location: locationId, startAt: await instantOf(DATE, "08:00"), endAt: noon})).status).toBe(200);
        expect(slotTimes(await slots({practitioner: undefined}))).toEqual([]);
        expect((await book({practitioner: undefined})).body.error_code).toBe("appointment_no_practitioner_available");
    }));

    it("offers nothing on a closed day, and the day after as usual", () => asCompany(async () => {
        await ClinicLocation.updateOne({_id: new ObjectId(locationId)}, {$set: {closures: [{date: DATE, reason: "Holiday"}]}});
        const listed = await slots({days: 2});
        expect(slotTimes(listed, 0)).toEqual([]);
        expect(slotTimes(listed, 1)).toHaveLength(8);
        expect((await book()).body.error_code).toBe("appointment_slot_unavailable");
    }));

    it("needs exactly one of a dentist or a location, and only this clinic's dentist", () => asCompany(async () => {
        const window = {startAt: await instantOf(DATE, "09:00"), endAt: await instantOf(DATE, "10:00")};
        expect((await timeOff({...window, practitioner: anaId, location: locationId})).body.error_code).toBe("schedule_exception_target_required");
        expect((await timeOff(window)).body.error_code).toBe("schedule_exception_target_required");
        const foreign = await request(app).put("/api/dentalClinic/scheduleException").set(callerHeader(outsider)).send({...window, practitioner: anaId});
        expect(foreign.body.error_code).toBe("practitioner_not_found");
    }));

    it("lets time off cover a cancelled appointment", () => asCompany(async () => {
        const booked = await staffBook();
        expect((await action("cancel", {_id: booked.body._id, reason: "Patient called"})).body.status).toBe("cancelled");
        const created = await timeOff({practitioner: anaId, startAt: await instantOf(DATE, "08:00"), endAt: await instantOf(DATE, "11:00")});
        expect(created.status).toBe(200);
    }));

    it("moves time off only where it clashes with no appointment, and keeps its end after its start", () => asCompany(async () => {
        // Hours on DATE, from its 09:00 slot (instantOf reads free slots, which time off removes).
        const nine = Date.parse(await instantOf(DATE, "09:00"));
        const at = (hour: number) => new Date(nine + (hour - 9) * 3_600_000).toISOString();
        expect((await staffBook()).status).toBe(200);
        const created = await timeOff({practitioner: anaId, startAt: at(13), endAt: at(14)});
        expect(created.status).toBe(200);
        const edit = (body: Record<string, unknown>) => request(app).patch("/api/dentalClinic/scheduleException").set(callerHeader(admin)).send({_id: created.body._id, ...body});

        expect((await edit({startAt: at(8), endAt: at(11)})).body.error_code).toBe("schedule_exception_overlaps_appointments");
        expect((await edit({startAt: at(15), endAt: at(14)})).body.error_code).toBe("form_not_correct");

        const moved = await edit({startAt: at(14), endAt: at(17), reason: "training"});
        expect(moved.status).toBe(200);
        const stored = await ScheduleException.findById(created.body._id);
        expect(stored!.startAt.toISOString()).toBe(at(14));
        expect(stored!.reason).toBe("training");
    }));
});

// TD-B235: the picker list answered 500, since its label (the start) was not read. TD-B242: the label was a raw UTC
// timestamp; it names the dentist and the local start in the clinic's zone.
describe("time off picker", {timeout: 60000}, () => {
    it("lists time off newest first, labelled with the dentist and local start, and finds one by its note", () => asCompany(async () => {
        const nine = await instantOf(DATE, "09:00");
        const ten = await instantOf(DATE, "10:00");
        const eleven = await instantOf(DATE, "11:00");
        expect((await timeOff({practitioner: anaId, startAt: nine, endAt: ten, internalNote: "Dentist congress"})).status).toBe(200);
        expect((await timeOff({practitioner: anaId, startAt: ten, endAt: eleven})).status).toBe(200);
        const select = (body: Record<string, unknown>) => request(app).post("/api/dentalClinic/scheduleException/select").set(callerHeader(admin)).send({page: 1, limit: 10, ...body});

        const all = await select({});
        expect(all.status).toBe(200);
        expect(all.body.data.map((option: {label: string}) => option.label)).toEqual([`Dr. Ana · ${DATE} 10:00`, `Dr. Ana · ${DATE} 09:00`]);
        expect((await select({name: "congress"})).body.data.map((option: {label: string}) => option.label)).toEqual([`Dr. Ana · ${DATE} 09:00`]);
    }));
});

describe("the panel's day view (P8.6)", {timeout: 60000}, () => {
    const dayView = (body: Record<string, unknown>) => request(app).post("/api/dentalClinic/clinicDay/view").set(callerHeader(admin)).send(body);

    it("lays out every active location when none is picked, with its opening hours, its dentists and the booking grid", () => asCompany(async () => {
        const second = await ClinicLocation.create({company: companyId, name: "Zurich West", timezone: ZURICH, openingHours: [], isActive: true});
        await ClinicLocation.create({company: companyId, name: "Closed branch", timezone: ZURICH, openingHours: [], isActive: false});
        expect((await staffBook()).status).toBe(200);

        const all = await dayView({date: DATE});
        expect(all.status).toBe(200);
        expect(all.body.data.slotIntervalMinutes).toBe(30);
        expect(all.body.data.locations.map((entry: {name: string}) => entry.name).sort()).toEqual(["Zurich Centre", "Zurich West"]);
        const centre = all.body.data.locations.find((entry: {_id: string}) => entry._id === locationId);
        expect(centre.opening).toHaveLength(1);
        expect(centre.practitioners.map((p: {displayName: string}) => p.displayName).sort()).toEqual(["Dr. Ana", "Dr. Ben"]);
        expect(all.body.data.locations.find((entry: {_id: string}) => entry._id === second._id.toString()).practitioners).toEqual([]);
        expect(all.body.data.appointments).toEqual([expect.objectContaining({locationId, practitionerId: anaId, serviceId})]);
        // Each dentist says which treatments they do, so a drag can tell whether they could take the appointment.
        expect(centre.practitioners.map((p: {serviceIds: string[]}) => p.serviceIds)).toEqual([[serviceId], [serviceId]]);

        const one = await dayView({date: DATE, location: locationId});
        expect(one.body.data.locations.map((entry: {_id: string}) => entry._id)).toEqual([locationId]);
    }));
});

describe("moving an appointment", {timeout: 60000}, () => {
    it("lets the patient move it into its own old window, keeping the dentist", () => asCompany(async () => {
        const {body} = await book();
        // 09:30 overlaps the 09:00 booking's clean-up; the booking does not block itself.
        const moved = await manage("/reschedule", {token: body.data.manageToken, date: DATE, time: "09:30"});
        expect(moved.status).toBe(200);
        const stored = await Appointment.findById(body.data.appointment._id);
        expect(String(stored!.practitioner)).toBe(anaId);
        expect(stored!.rescheduleCount).toBe(1);
        // The history reads the location's clock, the date once when the day stays the same.
        expect(stored!.timeline.at(-1)).toMatchObject({event: "rescheduled", note: `${DATE} 09:00 → 09:30`});
        expect(mail.sent.at(-1)).toMatchObject({kind: "rescheduled"});
    }));

    it("does not hand the patient to another dentist when theirs is busy", () => asCompany(async () => {
        const {body} = await book();
        await book({time: "10:00", patient: {...patient, email: "bob@example.com", firstName: "Bob"}});
        const refused = await manage("/reschedule", {token: body.data.manageToken, date: DATE, time: "10:00"});
        expect(refused.body.error_code).toBe("appointment_slot_unavailable");
        const stored = await Appointment.findById(body.data.appointment._id);
        expect(stored!.startAt.toISOString()).toBe(body.data.appointment.startAt);
        expect(stored!.rescheduleCount).toBe(0);
    }));

    it("refuses a patient's move after the reschedule deadline the booking was made with", () => asCompany(async () => {
        const {body} = await book();
        // The clinic shortens its deadline later; the patient keeps the 12 hours they booked under.
        await ClinicConfig.updateOne({company: companyId}, {$set: {rescheduleDeadlineHours: 1}});
        await Appointment.updateOne({}, {$set: {startAt: new Date(Date.now() + 3 * HOUR)}});
        const refused = await manage("/reschedule", {token: body.data.manageToken, date: DATE, time: "10:30"});
        expect(refused.body.error_code).toBe("appointment_reschedule_deadline_passed");
        expect(refused.body.message).toContain("12");
    }));

    it("lets staff move it to another dentist, freeing the old time and asking for a new reminder", () => asCompany(async () => {
        const booked = await staffBook();
        await Appointment.updateOne({_id: new ObjectId(booked.body._id)}, {$set: {reminderSentAt: new Date()}});
        const moved = await action("reschedule", {_id: booked.body._id, date: DATE, time: "10:00", practitioner: benId});
        expect(moved.status).toBe(200);
        const stored = await Appointment.findById(booked.body._id);
        expect(String(stored!.practitioner)).toBe(benId);
        expect(stored!.snapshot.practitionerName).toBe("Dr. Ben");
        expect(stored!.reminderSentAt).toBeUndefined();
        expect(stored!.manageTokenVersion).toBe(2);
        expect(slotTimes(await slots())).toContain("09:00");
    }));
});

describe("cancelling and closing", {timeout: 60000}, () => {
    it("keeps the cancellation deadline the patient booked under, while staff may cancel any time", () => asCompany(async () => {
        const {body} = await book();
        await ClinicConfig.updateOne({company: companyId}, {$set: {cancellationDeadlineHours: 1}});
        await Appointment.updateOne({}, {$set: {startAt: new Date(Date.now() + 3 * HOUR)}});
        expect((await manage("/cancel", {token: body.data.manageToken})).body.error_code).toBe("appointment_cancel_deadline_passed");

        const cancelled = await action("cancel", {_id: body.data.appointment._id, reason: "Dentist ill"});
        expect(cancelled.body).toMatchObject({status: "cancelled"});
        const stored = await Appointment.findById(body.data.appointment._id);
        expect(stored).toMatchObject({cancelledBy: "staff", cancellationReason: "Dentist ill"});
        expect((await action("cancel", {_id: body.data.appointment._id})).body.error_code).toBe("appointment_invalid_status");
        expect((await action("reschedule", {_id: body.data.appointment._id, date: DATE, time: "10:00"})).body.error_code).toBe("appointment_invalid_status");
        expect((await action("confirm", {_id: body.data.appointment._id})).body.error_code).toBe("appointment_invalid_status");
    }));

    it("closes a visit as completed only once it has started, and as missed only after the grace period", () => asCompany(async () => {
        const first = await staffBook();
        const second = await staffBook({time: "10:00"});
        expect((await action("complete", {_id: first.body._id})).body.error_code).toBe("appointment_too_early_to_close");

        await Appointment.updateOne({_id: new ObjectId(first.body._id)}, {$set: {startAt: new Date(Date.now() - 60000)}});
        expect((await action("complete", {_id: first.body._id})).body.status).toBe("completed");
        expect((await action("cancel", {_id: first.body._id})).body.error_code).toBe("appointment_invalid_status");

        // Grace is 15 minutes.
        await Appointment.updateOne({_id: new ObjectId(second.body._id)}, {$set: {startAt: new Date(Date.now() - 10 * 60000)}});
        expect((await action("noShow", {_id: second.body._id})).body.error_code).toBe("appointment_too_early_to_close");
        await Appointment.updateOne({_id: new ObjectId(second.body._id)}, {$set: {startAt: new Date(Date.now() - 20 * 60000)}});
        expect((await action("noShow", {_id: second.body._id})).body.status).toBe("no_show");
    }));

    it("ties a staff booking only to an account already in the clinic, never makes a stranger a member (DS-01)", () => asCompany(async () => {
        const stranger = new ObjectId();
        await User.collection.insertOne({_id: stranger, username: "stranger@example.com", companies: [], roles: []});
        const refused = await staffBook({customer: stranger.toString()});
        expect(refused.body.error_code).toBe("appointment_customer_not_found");
        expect((await User.collection.findOne({_id: stranger}))!.companies).toEqual([]);
        expect(await Appointment.countDocuments({})).toBe(0);
    }));

    it("lets a signed-in patient cancel their own appointment and nobody else's", () => asCompany(async () => {
        // A customer of the clinic already: staff can only book for its members.
        await User.collection.deleteMany({_id: new ObjectId(patientCaller.userId)});
        await User.collection.insertOne({_id: new ObjectId(patientCaller.userId), username: "patient@example.com", companies: [companyId], roles: [{_id: new ObjectId(), company: companyId, roles: [], active: "active"}]});
        const own = await staffBook({customer: patientCaller.userId});
        const cancel = (caller: TestCaller) => request(app).post("/api/dentalClinic/myAppointment/cancel").set(callerHeader(caller)).send({_id: own.body._id});

        expect((await cancel(otherPatientCaller)).body.error_code).toBe("appointment_not_found");
        const listed = await request(app).post("/api/dentalClinic/myAppointment/list").set(callerHeader(otherPatientCaller)).send({});
        expect(listed.body.data).toEqual([]);

        const cancelled = await cancel(patientCaller);
        expect(cancelled.body.data.status).toBe("cancelled");
        expect(await Appointment.findById(own.body._id)).toMatchObject({cancelledBy: "patient", status: "cancelled"});
    }));
});

describe("the front desk (dental Round 4)", {timeout: 60000}, () => {
    const single = (id: string) => request(app).post("/api/dentalClinic/appointment/single").set(callerHeader(admin)).send({_id: id});
    const folderOf = async (appointmentId: string) => Patient.findById((await Appointment.findById(appointmentId))!.patientRecord);

    it("marks the patient arrived from two hours before, then closes the visit at once, naming who did each step (DS-02, DS-14)", () => asCompany(async () => {
        await User.collection.deleteMany({_id: new ObjectId(admin.userId)});
        await User.collection.insertOne({_id: new ObjectId(admin.userId), username: "desk@example.com", name: "Dana", surname: "Desk", companies: [companyId], roles: []});
        const booked = await staffBook();
        expect((await action("arrived", {_id: booked.body._id})).body.error_code).toBe("appointment_arrival_too_early");

        await Appointment.updateOne({_id: new ObjectId(booked.body._id)}, {$set: {startAt: new Date(Date.now() + HOUR)}});
        expect((await action("arrived", {_id: booked.body._id})).body.status).toBe("arrived");
        // Arrived is not missed, and a visit in progress is not deleted.
        expect((await action("noShow", {_id: booked.body._id})).body.error_code).toBe("appointment_invalid_status");
        expect((await request(app).delete("/api/dentalClinic/appointment").set(callerHeader(admin)).send({_id: booked.body._id})).status).not.toBe(200);
        // The arrived patient is seen early: the visit closes before its booked time.
        expect((await action("complete", {_id: booked.body._id})).body.status).toBe("completed");

        const shown = await single(booked.body._id);
        // Every step staff took names them, the booking itself included.
        for (const step of shown.body.timeline) expect(step.by, step.event).toMatchObject({_id: admin.userId, name: "Dana", surname: "Desk"});
        expect(shown.body.timeline.map((step: {event: string}) => step.event)).toEqual(["created", "confirmed", "arrived", "completed"]);
    }));

    it("puts a wrong email or phone right on the booking and in the patient's folder (DS-04)", () => asCompany(async () => {
        const booked = await staffBook();
        const corrected = await action("correctContact", {_id: booked.body._id, email: "ada.l@example.com", phone: "+41 79 111 11 11"});
        expect(corrected.status).toBe(200);
        expect((await Appointment.findById(booked.body._id))!.patient).toMatchObject({email: "ada.l@example.com", phone: "+41 79 111 11 11"});
        expect(await folderOf(booked.body._id)).toMatchObject({email: "ada.l@example.com", phone: "+41 79 111 11 11"});
    }));

    it("books a double click once (DS-13), in the language picked for a new patient (DS-16)", () => asCompany(async () => {
        const idempotencyKey = key();
        const first = await staffBook({idempotencyKey, patientLanguage: "de-CH"});
        expect(first.status).toBe(200);
        expect((await staffBook({idempotencyKey, time: "10:00"})).body.error_code).toBe("appointment_already_booked");
        expect(await Appointment.countDocuments({})).toBe(1);
        expect((await folderOf(first.body._id))!.preferredLanguage).toBe("de-CH");
    }));

    it("books a returning patient's folder with their portal account, so the visit shows in it (DS-03)", () => asCompany(async () => {
        const account = new ObjectId();
        const folder = await Patient.create({company: companyId, number: "PT-9", firstName: "Nina", lastName: "Weber", email: "nina@example.com", phone: "+41 79 222 22 22", account, source: "portal"});
        const booked = await staffBook({patientRecord: folder._id.toString(), patient: undefined});
        expect(booked.status).toBe(200);
        expect(String((await Appointment.findById(booked.body._id))!.customer)).toBe(account.toString());
    }));

    it("offers staff free times at short notice and far ahead, which online booking does not (DS-07)", () => asCompany(async () => {
        await ClinicConfig.updateOne({company: companyId}, {$set: {minNoticeHours: 72, maxAdvanceDays: 10}});
        const farAhead = localDateAhead(200, 3);
        const staffSlots = (date: string) => request(app).post("/api/dentalClinic/clinicDay/slots").set(callerHeader(admin))
            .send({service: serviceId, location: locationId, practitioner: anaId, fromDate: date, days: 1});
        expect(slotTimes(await staffSlots(farAhead))).toContain("09:00");
        expect(slotTimes(await slots({fromDate: farAhead}))).toEqual([]);
        expect((await staffBook()).status).toBe(200);
        expect(slotTimes(await staffSlots(DATE))).not.toContain("09:00");
    }));

    it("shows a dentist linked to their profile only their own column of the day (DS-06)", () => asCompany(async () => {
        const dentistCaller: TestCaller = {...admin, userId: new ObjectId().toString(), isAdmin: false};
        await Practitioner.updateOne({_id: new ObjectId(anaId)}, {$set: {staffUser: new ObjectId(dentistCaller.userId)}});
        await staffBook({practitioner: benId});
        const day = await request(app).post("/api/dentalClinic/clinicDay/view").set(callerHeader(dentistCaller)).send({date: DATE, location: locationId});
        expect(day.status).toBe(200);
        expect(day.body.data.locations[0].practitioners.map((p: {displayName: string}) => p.displayName)).toEqual(["Dr. Ana"]);
        expect(day.body.data.appointments).toEqual([]);
    }));

    it("keeps no raw reason when the patient cancels online (DS-15)", () => asCompany(async () => {
        const {body} = await book();
        expect((await manage("/cancel", {token: body.data.manageToken})).status).toBe(200);
        const stored = await Appointment.findById(body.data.appointment._id);
        expect(stored).toMatchObject({status: "cancelled", cancelledBy: "patient"});
        expect(stored!.cancellationReason).toBeUndefined();
        expect(stored!.timeline.at(-1)!.note).toBeUndefined();
        // An online booking names no staff member.
        expect(stored!.timeline.every((step) => !step.by)).toBe(true);
    }));
});

describe("the patient's side (dental Round 5)", {timeout: 60000}, () => {
    const view = (token: string) => request(app).post("/api/dentalClinic/clinicStorefront/manage").set(callerHeader(admin)).send({token});

    it("lets the patient move their visit by a little: their own time does not block the times next to it (DS-24)", () => asCompany(async () => {
        const {body} = await book();
        // 09:00 + 30 min + 15 min clean-up keeps 09:00 and 09:30 busy for anyone else.
        expect(slotTimes(await slots())).not.toContain("09:30");
        const own = slotTimes(await slots({manageToken: body.data.manageToken}));
        expect(own).toEqual(expect.arrayContaining(["09:00", "09:30"]));
        expect((await slots({manageToken: "not-a-link"})).body.error_code).toBe("link_no_longer_valid");
    }));

    it("offers Move only while the treatment is still booked online, and gives the clinic's phone (DS-25, DS-27)", () => asCompany(async () => {
        await ClinicLocation.updateOne({_id: new ObjectId(locationId)}, {$set: {phone: "+41 44 000 00 00"}});
        const {body} = await book();
        expect((await view(body.data.manageToken)).body.data).toMatchObject({canReschedule: true, locationPhone: "+41 44 000 00 00"});
        await ClinicService.updateOne({_id: new ObjectId(serviceId)}, {$set: {onlineBookable: false}});
        expect((await view(body.data.manageToken)).body.data).toMatchObject({canReschedule: false, canCancel: true});
    }));

    it("tells staff when the patient moves their visit, as when they book or cancel (DS-17)", () => asCompany(async () => {
        await ClinicConfig.updateOne({company: companyId}, {$set: {notifyUsers: [new ObjectId(admin.userId)]}});
        const {body} = await book();
        alerts.length = 0;
        expect((await manage("/reschedule", {token: body.data.manageToken, date: DATE, time: "10:00"})).status).toBe(200);
        expect(alerts.map((alert) => alert.code)).toEqual(["APPOINTMENT_RESCHEDULED"]);
        expect(alerts[0].payload).toMatchObject({number: body.data.appointment.number, timeZone: ZURICH});
        // Staff moving it themselves do not alert themselves.
        alerts.length = 0;
        expect((await action("reschedule", {_id: body.data.appointment._id, date: DATE, time: "11:00"})).status).toBe(200);
        expect(alerts).toEqual([]);
    }));

    it("lists visits over but still open as \"To close\", alerts once a day while any wait, and asks the patient for a review on closing (DS-19)", () => asCompany(async () => {
        await ClinicConfig.updateOne({company: companyId}, {$set: {notifyUsers: [new ObjectId(admin.userId)]}});
        const online = await book();
        const staff = await staffBook({time: "10:00", patient: {...patient, email: "bob@example.com", firstName: "Bob"}});
        await Appointment.updateMany({}, {$set: {startAt: new Date(Date.now() - 2 * HOUR), endAt: new Date(Date.now() - HOUR)}});
        const list = await request(app).post("/api/dentalClinic/appointment").set(callerHeader(admin)).send({limit: 10, offset: 0, when: "toClose"});
        expect(list.body.data).toHaveLength(2);

        alerts.length = 0;
        expect(await runAppointmentsToCloseAlert(companyId)).toBe(2);
        expect(alerts).toEqual([expect.objectContaining({code: "APPOINTMENTS_TO_CLOSE", payload: expect.objectContaining({count: 2})})]);

        mail.sent = [];
        expect((await action("complete", {_id: online.body.data.appointment._id})).body.status).toBe("completed");
        expect((await action("noShow", {_id: staff.body._id})).body.status).toBe("no_show");
        // Only the online booking may be reviewed (D202), so only it gets the email.
        expect(mail.sent.map((message) => message.kind)).toEqual(["visitCompleted"]);
        alerts.length = 0;
        expect(await runAppointmentsToCloseAlert(companyId)).toBe(0);
        expect(alerts).toEqual([]);
    }));
});

describe("correctness (dental Round 6)", {timeout: 60000}, () => {
    it("refuses switching the clinic currency while treatments have prices, which would relabel them (DS-38)", () => asCompany(async () => {
        const config = await ClinicConfig.findOne({company: companyId});
        const required = ["slotIntervalMinutes", "minNoticeHours", "maxAdvanceDays", "cancellationDeadlineHours", "rescheduleDeadlineHours",
            "noShowGraceMinutes", "reminderHoursBefore", "retentionMonths", "responseTargetHours", "quoteValidityDays"] as const;
        const form = {_id: config!._id.toString(), ...Object.fromEntries(required.map((field) => [field, config![field]]))};
        const euro = await Currency.create({name: "Euro", symbol: "€", abbreviation: "EUR", decimalPlaces: 2, company: companyId});
        const save = (currency: string) => request(app).patch("/api/dentalClinic/clinicConfig").set(callerHeader(admin)).send({...form, currency});

        // The Check-up costs CHF 120.
        const refused = await save(euro._id.toString());
        expect(refused.body.error_code).toBe("clinic_currency_change_with_prices");
        expect(refused.body.message).toContain("1");
        // Saving with the same currency is fine.
        expect((await save(String(config!.currency))).status).toBe(200);

        await ClinicService.updateOne({_id: new ObjectId(serviceId)}, {$set: {priceType: "on_request"}});
        expect((await save(euro._id.toString())).status).toBe(200);
        expect(String((await ClinicConfig.findOne({company: companyId}))!.currency)).toBe(euro._id.toString());
    }));

    it("shows staff picking a treatment how long it takes (LV-04)", () => asCompany(async () => {
        const options = await request(app).post("/api/dentalClinic/clinicService/select").set(callerHeader(admin)).send({page: 1, limit: 10});
        expect(options.body.data).toEqual([expect.objectContaining({value: serviceId, label: "Check-up · 30 min"})]);
    }));

    it("tells staff of each review a patient writes (DS-44)", () => asCompany(async () => {
        await ClinicConfig.updateOne({company: companyId}, {$set: {notifyUsers: [new ObjectId(admin.userId)]}});
        const {body} = await book();
        await Appointment.updateOne({}, {$set: {status: "completed"}});
        alerts.length = 0;
        const reviewed = await manage("/review", {token: body.data.manageToken, rating: 5, comment: "Gentle and quick."});
        expect(reviewed.status).toBe(200);
        expect(alerts.map((alert) => alert.code)).toEqual(["CLINIC_REVIEW_NEW"]);
    }));
});

describe("staff booking outside the hours (TD-B294)", {timeout: 60000}, () => {
    it("books an emergency outside the dentist's hours on purpose, never over another visit", () => asCompany(async () => {
        // Dr. Ana works 08:00 to 12:00.
        expect((await staffBook({time: "19:00"})).body.error_code).toBe("appointment_slot_unavailable");
        const emergency = await staffBook({time: "19:00", outsideHours: true});
        expect(emergency.status).toBe(200);
        expect(mail.sent.map((message) => message.kind)).toEqual(["confirmed"]);
        expect((await staffBook({time: "19:15", outsideHours: true, patient: {...patient, email: "bob@example.com"}})).body.error_code).toBe("appointment_slot_unavailable");
    }));

    it("records a visit afterwards: confirmed, no email, waiting under To close (D209)", () => asCompany(async () => {
        const yesterday = addLocalDays(localDateOf(new Date(), ZURICH), -1);
        expect((await staffBook({date: yesterday, time: "10:00"})).body.error_code).toBe("appointment_in_past");
        const recorded = await staffBook({date: yesterday, time: "10:00", outsideHours: true});
        expect(recorded.status).toBe(200);
        expect(recorded.body.status).toBe("confirmed");
        expect(mail.sent).toEqual([]);
        const toClose = await request(app).post("/api/dentalClinic/appointment").set(callerHeader(admin)).send({limit: 10, offset: 0, when: "toClose"});
        expect(toClose.body.data.map((row: {_id: string}) => row._id)).toEqual([recorded.body._id]);
    }));
});

describe("the medical history questionnaire by email (TD-B295)", {timeout: 60000}, () => {
    const answers = MEDICAL_HISTORY_QUESTIONS.map((question) => ({question, answer: "no"}));
    const linkFor = (patientId: ObjectId, version: number) => generateRecordAccessToken({purpose: "patientHistory", companyId, recordId: patientId, version});
    const storefront = (path: string, body: Record<string, unknown>) => request(app).post(`/api/dentalClinic/clinicStorefront${path}`).set(callerHeader(admin)).send(body);

    it("emails a link that opens once, saves to the folder, and stops after use or a newer link", () => asCompany(async () => {
        const noEmail = await Patient.create({company: companyId, number: "PT-8", firstName: "Besa", lastName: "Leka", preferredLanguage: "sq-AL", source: "other"});
        const send = (id: ObjectId) => request(app).post("/api/dentalClinic/patient/sendMedicalHistoryLink").set(callerHeader(admin)).send({_id: id.toString()});
        expect((await send(noEmail._id)).body.error_code).toBe("patient_history_link_no_email");

        const folder = await Patient.create({company: companyId, number: "PT-9", firstName: "Besa", lastName: "Leka", email: "besa@example.com", preferredLanguage: "sq-AL", source: "other"});
        expect((await send(folder._id)).status).toBe(200);
        expect((await send(folder._id)).status).toBe(200);
        // The first link was replaced by the second.
        expect((await storefront("/medicalHistory/open", {token: linkFor(folder._id, 1)})).body.error_code).toBe("link_no_longer_valid");
        const token = linkFor(folder._id, 2);
        // It names the patient and the clinic, and nothing they answered before.
        expect((await storefront("/medicalHistory/open", {token})).body.data).toEqual({firstName: "Besa", clinicName: "Smile Clinic"});

        expect((await storefront("/medicalHistory", {token, answers, signedName: "Besa Leka"})).status).toBe(200);
        const saved = (await Patient.findById(folder._id))!;
        expect(saved.medicalHistory?.signedName).toBe("Besa Leka");
        expect(saved.medicalHistory?.answers).toHaveLength(MEDICAL_HISTORY_QUESTIONS.length);
        expect((await storefront("/medicalHistory", {token, answers, signedName: "Someone Else"})).body.error_code).toBe("link_no_longer_valid");
    }));
});

describe("changes that would strand bookings still to come (dental Round 2)", {timeout: 60000}, () => {
    const remove = (id: string) => request(app).delete("/api/dentalClinic/appointment").set(callerHeader(admin)).send({_id: id});
    const post = (path: string, body: Record<string, unknown>) => request(app).post(path).set(callerHeader(admin)).send(body);
    const patch = (path: string, body: Record<string, unknown>) => request(app).patch(path).set(callerHeader(admin)).send(body);

    it("refuses deleting an appointment still to come; it is cancelled instead (DS-10)", () => asCompany(async () => {
        const booked = await staffBook();
        expect((await remove(booked.body._id)).body.error_code).toBe("appointment_cancel_before_delete");
        await action("cancel", {_id: booked.body._id});
        expect((await remove(booked.body._id)).status).toBe(200);
    }));

    it("refuses switching a location or treatment off, or taking one away from a dentist, while bookings are to come (DS-35, DS-36)", () => asCompany(async () => {
        await staffBook();
        expect((await post("/api/dentalClinic/clinicLocation/deactivate", {_id: locationId})).body.error_code).toBe("clinic_location_has_future_appointments");
        expect((await post("/api/dentalClinic/clinicService/deactivate", {_id: serviceId})).body.error_code).toBe("clinic_service_has_future_appointments");
        const ana = await Practitioner.findById(anaId);
        const removed = await patch("/api/dentalClinic/practitioner", {_id: anaId, displayName: ana!.displayName, role: ana!.role, services: []});
        expect(removed.body.error_code).toBe("practitioner_removed_has_future_appointments");
        expect((await ClinicLocation.findById(locationId))!.isActive).toBe(true);
    }));

    it("refuses a closure day the location has bookings on (DS-37)", () => asCompany(async () => {
        await staffBook();
        const location = await ClinicLocation.findById(locationId);
        const edit = (closures: {date: string; reason?: string}[]) =>
            patch("/api/dentalClinic/clinicLocation", {_id: locationId, name: location!.name, timezone: location!.timezone, closures});
        expect((await edit([{date: DATE, reason: "Staff training"}])).body.error_code).toBe("clinic_location_closure_has_appointments");
        const free = await edit([{date: addLocalDays(DATE, 1)}]);
        expect(free.body.error_code).toBeUndefined();
    }));

    it("reminds staff once of an unconfirmed request, then cancels it before its time so the patient does not come (DS-18)", () => asCompany(async () => {
        const booked = await staffBook();
        const id = new ObjectId(booked.body._id);
        await Appointment.collection.updateOne({_id: id}, {$set: {status: "pending", createdAt: new Date(Date.now() - 3 * HOUR)}});
        await runPendingAppointmentFollowUp(companyId);
        await runPendingAppointmentFollowUp(companyId);
        const reminded = await Appointment.findById(id);
        expect(reminded!.status).toBe("pending");
        expect(reminded!.timeline.filter((entry) => entry.event === "confirmation_reminded")).toHaveLength(1);

        await Appointment.collection.updateOne({_id: id}, {$set: {startAt: new Date(Date.now() + HOUR), endAt: new Date(Date.now() + 2 * HOUR)}});
        await runPendingAppointmentFollowUp(companyId);
        expect((await Appointment.findById(id))!.status).toBe("cancelled");
    }));
});

describe("estimate requests need a way to pay the deposit (dental Round 2)", {timeout: 60000}, () => {
    it("switches requests on only once the clinic has a bank account, and lets a clinic already taking them keep saving (LV-14)", () => asCompany(async () => {
        const config = await ClinicConfig.findOne({company: companyId});
        // The settings form sends its required fields with every save.
        const required = ["slotIntervalMinutes", "minNoticeHours", "maxAdvanceDays", "cancellationDeadlineHours", "rescheduleDeadlineHours",
            "noShowGraceMinutes", "reminderHoursBefore", "retentionMonths", "responseTargetHours", "quoteValidityDays"] as const;
        const form = {_id: config!._id.toString(), currency: String(config!.currency), ...Object.fromEntries(required.map((field) => [field, config![field]]))};
        const turnOn = () => request(app).patch("/api/dentalClinic/clinicConfig").set(callerHeader(admin)).send({...form, inquiriesEnabled: true});
        try {
            expect((await turnOn()).body.error_code).toBe("clinic_setup_missing_bank_account");
            await Company.collection.updateOne({_id: companyId}, {$set: {bankAccount: {holder: "Smile Clinic", iban: "CH9300762011623852957"}}});
            expect((await turnOn()).body.inquiriesEnabled).toBe(true);
            await Company.collection.updateOne({_id: companyId}, {$unset: {bankAccount: 1}});
            expect((await turnOn()).body.error_code).toBeUndefined();
        } finally {
            await Company.collection.updateOne({_id: companyId}, {$unset: {bankAccount: 1}});
        }
    }));
});
