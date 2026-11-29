import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {connectTestDatabase, disconnectTestDatabase} from "@coreModule/_tests/testDatabase";

import {ObjectId} from "mongodb";
import request from "supertest";

vi.mock("@coreModule/utilities/middlewares/authMW", async () =>
    (await import("@coreModule/_tests/httpHarness")).authMWStub);
vi.mock("@coreModule/utilities/middlewares/rateLimiter", () => ({
    rateLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
const {portal} = vi.hoisted(() => ({
    portal: {platformId: "", listed: [] as string[]},
}));
// A portal account is the `x-auth-token` "account:<id>"; it belongs to the platform company.
vi.mock("@coreModule/domain/publicChat/publicChatCustomer", () => ({
    tryResolvePublicChatCustomer: async ({token}: {token: string}) => {
        const [kind, id] = token.split(":");
        if (kind !== "account") return null;
        const {ObjectId: Id} = await import("mongodb");
        return {user: {_id: new Id(id)}, companyId: new Id(portal.platformId)};
    },
    requirePortalAccount: async (customer: {user: unknown} | undefined) => {
        if (!customer) {
            const {apiValidationException} = await import("armonia/src/modules/core/helpers/exceptions");
            throw apiValidationException("no_token", "token", null, "en-US");
        }
        return customer.user;
    },
}));
vi.mock("@coreModule/utilities/marketing/portalCompanies", async (importOriginal) => {
    const original = await importOriginal<typeof import("@coreModule/utilities/marketing/portalCompanies")>();
    const {ObjectId: Id} = await import("mongodb");
    return {
        ...original,
        portalListedCompanyIds: async () => portal.listed.map((id) => new Id(id)),
        findPlatformCompany: async () => ({_id: new Id(portal.platformId), name: "Platform"}),
        portalCompanyCards: async (ids: {toString(): string}[]) => ids.map((id) => ({_id: id.toString(), name: `Clinic ${id.toString().slice(-4)}`, slug: id.toString(), cities: []})),
        addressCitiesByCompany: async () => new Map(),
    };
});
const {mail} = vi.hoisted(() => ({mail: {sent: [] as {kind: string; email: string}[]}}));
vi.mock("@dentalClinicModule/utilities/emails/sendPatientMail", () => ({
    sendPatientMail: vi.fn(async () => undefined),
    sendInquiryMail: vi.fn(async (message: {kind: string; email: string}) => {
        mail.sent.push(message);
    }),
    patientSmsText: () => "",
}));

import {allPermissionTags, appFor, callerHeader, type TestCaller} from "@coreModule/_tests/httpHarness";
import Media from "@coreModule/database/schemas/media/media";
import Company from "@coreModule/database/schemas/company/company";
import Role from "@coreModule/database/schemas/role/role";
import * as inquiryRoute from "@dentalClinicModule/api/dentalClinic/private/clinicInquiry";
import * as portalRoute from "@dentalClinicModule/api/dentalClinic/public/patientPortal";
import ClinicService from "@dentalClinicModule/database/schemas/clinicService/clinicService";
import ClinicReview from "@dentalClinicModule/database/schemas/clinicReview/clinicReview";
import Currency from "@coreModule/database/schemas/currency/currency";
import ClinicConfig from "@dentalClinicModule/database/schemas/clinicConfig/clinicConfig";
import ClinicInquiry from "@dentalClinicModule/database/schemas/clinicInquiry/clinicInquiry";
import ClinicMessage from "@dentalClinicModule/database/schemas/clinicMessage/clinicMessage";
import Patient from "@dentalClinicModule/database/schemas/patient/patient";
import {asCrossTenant} from "@coreModule/utilities/endpoints/tenantScope";
import AuditLog from "@coreModule/database/schemas/auditLog/auditLog";
import User from "@coreModule/database/schemas/user/user";
import * as auditLogRoute from "@coreModule/api/auxiliary/private/auditLog";
import {registerAuditTimelineMasks} from "@coreModule/domain/audit/auditTimelineMasks";
import {dentalClinicAuditTimelineMasks} from "@dentalClinicModule/domain/audit/inquiryAuditMask";
import {clinicAlertReceivers} from "@dentalClinicModule/utilities/services/clinicAlertReceivers";

const platformId = new ObjectId();
const clinicA = new ObjectId();
const clinicB = new ObjectId();
const clinicC = new ObjectId();
const accountId = new ObjectId();
const otherAccountId = new ObjectId();
/** Fixtures and direct checks span several companies; each route call still runs as its caller's company (D16). */
const acrossCompanies = <T>(fn: () => PromiseLike<T>): Promise<T> => asCrossTenant("test fixtures span companies", fn);
// dentalClinic routes run with tenant scoping enforced (D16), as in the dev profiles.
const app = appFor([...[inquiryRoute, portalRoute].map((route) => ({...route, module: "dentalClinic"})), auditLogRoute]);

let staffA: TestCaller;
let staffB: TestCaller;
let patientCaller: TestCaller;

const ORIGIN = "http://portal.localhost";
const asPatient = (path: string, body: Record<string, unknown>, account: ObjectId = accountId) =>
    request(app).post(`/api/dentalClinic/patientPortal${path}`)
        .set(callerHeader(patientCaller))
        .set("x-auth-token", `account:${account.toString()}`)
        .send({origin: ORIGIN, ...body});
const asClinic = (caller: TestCaller, path: string, body: Record<string, unknown>) =>
    request(app).post(`/api/dentalClinic/clinicInquiry${path}`).set(callerHeader(caller)).send(body);

/** A file the patient uploaded ahead of the request, as `/upload` leaves it. */
const upload = (name: string, owner: ObjectId = accountId) => Media.create({
    type: "image",
    originalName: name,
    fileName: name,
    mimeType: "image/jpeg",
    extension: ".jpg",
    metadata: {size: 10, extension: ".jpg", mime: "image/jpeg", safeCheckedFlag: true},
    company: platformId,
    createdBy: owner,
    pendingReference: true,
});

const sendRequest = (body: Record<string, unknown> = {}) => asPatient("/requests", {
    clinics: [clinicA.toString(), clinicB.toString()],
    contact: {firstName: "Giulia", lastName: "Bianchi", email: "giulia@example.com", phone: "+39 333 000 0000", preferredLanguage: "it-IT"},
    treatmentsWanted: ["implant", "crown"],
    description: "Two missing molars, lower left.",
    acceptConsent: true,
    consentVersion: "2026-10",
    idempotencyKey: `key-${new ObjectId().toString()}`,
    ...body,
});

beforeAll(async () => {
    await connectTestDatabase();
    // Every model's indexes built up front: a build running beside a transaction makes it retry.
    await Promise.all([ClinicInquiry, ClinicMessage, Patient, ClinicConfig, Media].map((model) => model.init()));
    portal.platformId = platformId.toString();
    portal.listed = [clinicA.toString(), clinicB.toString()];
    const permissions = allPermissionTags([ClinicInquiry, ClinicMessage]);
    staffA = {userId: new ObjectId().toString(), companyId: clinicA.toString(), isAdmin: true, permissions, modules: ["dentalClinic"]};
    staffB = {userId: new ObjectId().toString(), companyId: clinicB.toString(), isAdmin: true, permissions};
    patientCaller = {userId: accountId.toString(), companyId: platformId.toString()};
    registerAuditTimelineMasks("dentalClinic", dentalClinicAuditTimelineMasks);
    // The portal account, so a history entry the patient made can name them.
    await User.collection.deleteMany({_id: accountId});
    await User.collection.insertOne({_id: accountId, name: "Giulia", surname: "Bianchi", email: "giulia@example.com"});
}, 120000);

afterAll(async () => {
    await disconnectTestDatabase();
});

beforeEach(() => acrossCompanies(async () => {
    await Promise.all([ClinicInquiry, ClinicMessage, Patient, ClinicConfig, Media].map((model) => model.collection.deleteMany({})));
    mail.sent = [];
    // Emails name the clinic, so the companies must exist; only their names are read.
    await Company.collection.deleteMany({});
    await Company.collection.insertMany([clinicA, clinicB, clinicC, platformId].map((_id, index) => ({_id, name: `Company ${index}`, vat: `VAT-${index}`})));
    // Each company's sign-up role, as every company has from its creation: without it opening a patient's folder
    // builds the whole default role set, about ten seconds (TD-T19).
    await Role.collection.deleteMany({});
    await Role.collection.insertMany([clinicA, clinicB, clinicC, platformId].map((company, index) =>
        ({name: "Patient", slug: `patient_${index}`, company, isSignupDefault: true, isAdmin: false, permissions: []})));
}));

describe("choosing clinics (dental Round 5)", {timeout: 60000}, () => {
    it("shows each clinic's rating and its lowest listed price per treatment, in its currency (LV-19)", () => acrossCompanies(async () => {
        await Promise.all([ClinicService, ClinicReview, Currency].map((model) => model.collection.deleteMany({})));
        const euro = await Currency.create({name: "Euro", symbol: "€", abbreviation: "EUR", decimalPlaces: 2, company: clinicA});
        await ClinicConfig.create({company: clinicA, currency: euro._id, inquiriesEnabled: true});
        const service = (name: string, category: string, priceType: string, price: number | undefined, perTooth = false) =>
            ({company: clinicA, name, slug: name.toLowerCase().replace(/\s+/g, "-"), category, priceType, price, perTooth, durationMinutes: 60, isActive: true, isPublic: true, deletedAt: null});
        await ClinicService.collection.insertMany([
            service("Implant premium", "implant", "fixed", 900, true),
            service("Implant", "implant", "from", 650, true),
            service("Crown", "crown", "fixed", 300),
            service("Bone graft", "bone_graft", "on_request", undefined),
        ]);
        await ClinicReview.collection.insertMany([5, 4].map((rating) => ({company: clinicA, appointment: new ObjectId(), rating, deletedAt: null})));

        const listed = await asPatient("/clinics", {});
        const clinic = listed.body.data.find((row: {_id: string}) => row._id === clinicA.toString());
        expect(clinic).toMatchObject({rating: {average: 4.5, count: 2}, currency: {_id: euro._id.toString(), abbreviation: "EUR"}});
        // On-request prices are not a "from" price.
        expect(clinic.fromPrices).toEqual([{category: "implant", price: 650, perTooth: true}, {category: "crown", price: 300, perTooth: false}]);
        expect(listed.body.data.find((row: {_id: string}) => row._id === clinicB.toString())).toMatchObject({fromPrices: []});
    }));
});

describe("a patient's request to several clinics", {timeout: 60000}, () => {
    it("keeps the first country the patient gives on their account, for the next form (TD-F178, D211)", () => acrossCompanies(async () => {
        await User.collection.updateOne({_id: accountId}, {$unset: {country: ""}});
        const albania = new ObjectId();
        const contactWith = (country: ObjectId) => ({firstName: "Giulia", lastName: "Bianchi", preferredLanguage: "it-IT", country: country.toString()});
        expect((await sendRequest({contact: contactWith(albania)})).status).toBe(200);
        expect(String((await User.collection.findOne({_id: accountId}))?.country)).toBe(albania.toString());
        expect((await sendRequest({contact: contactWith(new ObjectId()), idempotencyKey: `key-${new ObjectId().toString()}`})).status).toBe(200);
        expect(String((await User.collection.findOne({_id: accountId}))?.country)).toBe(albania.toString());
    }));

    it("opens one inquiry per clinic, shares the X-ray with exactly those clinics, and answers a retry with the same request", () => acrossCompanies(async () => {
        const opg = await upload("opg.jpg");
        const key = `key-${new ObjectId().toString()}`;
        const first = await sendRequest({files: [opg._id.toString()], idempotencyKey: key});
        expect(first.status).toBe(200);
        expect(first.body.data.inquiries).toBe(2);

        const inquiries = await ClinicInquiry.find({requestGroup: first.body.data.requestGroup});
        expect(inquiries.map((inquiry) => String(inquiry.company)).sort()).toEqual([clinicA.toString(), clinicB.toString()].sort());
        expect(inquiries.every((inquiry) => inquiry.status === "new" && !inquiry.contactShared && inquiry.source === "portal")).toBe(true);

        const shared = await Media.findById(opg._id);
        expect(shared!.sharedWithCompanies.map(String).sort()).toEqual([clinicA.toString(), clinicB.toString()].sort());
        // Clinics see a neutral name, never the patient's own file name (DT-33).
        expect(shared).toMatchObject({originalName: `image-${opg._id.toString().slice(-6)}.jpg`, fileName: `image-${opg._id.toString().slice(-6)}.jpg`});
        expect(shared!.pendingReference).toBeUndefined();
        expect(mail.sent).toEqual([expect.objectContaining({kind: "requestSent", email: "giulia@example.com"})]);

        const retry = await sendRequest({files: [opg._id.toString()], idempotencyKey: key});
        expect(retry.body.data.requestGroup).toBe(first.body.data.requestGroup);
        expect(await ClinicInquiry.countDocuments({})).toBe(2);
    }));

    it("refuses clinics that do not take requests here, someone else's files, and a request without consent", () => acrossCompanies(async () => {
        expect((await sendRequest({clinics: [clinicC.toString()]})).body.error_code).toBe("inquiry_clinic_not_available");
        const foreign = await upload("theirs.jpg", otherAccountId);
        expect((await sendRequest({files: [foreign._id.toString()]})).body.error_code).toBe("inquiry_file_not_found");
        expect((await sendRequest({acceptConsent: false})).body.error_code).toBe("inquiry_consent_required");
        expect((await sendRequest({treatmentsWanted: ["teleportation"]})).body.error_code).toBe("inquiry_invalid_treatments");
        expect(await ClinicInquiry.countDocuments({})).toBe(0);
    }));
});

describe("working the request at a clinic", {timeout: 60000}, () => {
    it("hides the patient's contact until they share it, and opens their folder only then", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const inquiry = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicA});

        const listed = await request(app).post("/api/dentalClinic/clinicInquiry").set(callerHeader(staffA)).send({limit: 10, offset: 0});
        expect(listed.body.data).toHaveLength(1);
        expect(listed.body.data[0].contact).toMatchObject({firstName: "Giulia", lastName: "B."});
        expect(listed.body.data[0].contact.email).toBeUndefined();

        expect((await asClinic(staffA, "/convert", {_id: inquiry!._id.toString()})).body.error_code).toBe("inquiry_contact_not_shared");

        await asPatient("/shareContact", {inquiry: inquiry!._id.toString()});
        const converted = await asClinic(staffA, "/convert", {_id: inquiry!._id.toString()});
        expect(converted.body.status).toBe("converted");
        expect(converted.body.contact.email).toBe("giulia@example.com");
        const folder = await Patient.findOne({company: clinicA});
        expect(folder).toMatchObject({firstName: "Giulia", lastName: "Bianchi", source: "portal", preferredLanguage: "it-IT"});
        expect(String(folder!.account)).toBe(accountId.toString());
        // The other clinic still sees a masked request.
        expect((await ClinicInquiry.findOne({company: clinicB}))!.contactShared).toBe(false);
    }));

    it("asks for a panoramic X-ray, which the patient sends to that clinic only", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const atA = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicA});

        const asked = await asClinic(staffA, "/requestInfo", {_id: atA!._id.toString(), kinds: ["opg"], note: "A recent panoramic, please."});
        expect(asked.body.status).toBe("info_requested");
        expect(asked.body.firstResponseAt).toBeTruthy();
        expect(mail.sent.at(-1)).toMatchObject({kind: "infoRequested", requested: ["opg"]});

        const opg = await upload("opg.jpg");
        const attached = await asPatient("/attach", {inquiry: atA!._id.toString(), files: [opg._id.toString()], fulfils: ["opg"]});
        expect(attached.body.data).toMatchObject({status: "in_review", openInfoRequests: []});
        expect((await Media.findById(opg._id))!.sharedWithCompanies.map(String)).toEqual([clinicA.toString()]);
        // Files are not messages: the inbox's unread count stays the chat's (LV-17).
        expect((await ClinicInquiry.findById(atA!._id))!.unreadForClinic).toBe(0);

        // Another account cannot touch this inquiry.
        expect((await asPatient("/attach", {inquiry: atA!._id.toString(), files: [opg._id.toString()]}, otherAccountId)).body.error_code).toBe("inquiry_not_found");
    }));

    it("takes a declining clinic's access to the files away and tells the patient", () => acrossCompanies(async () => {
        const opg = await upload("opg.jpg");
        const {body} = await sendRequest({files: [opg._id.toString()]});
        const atB = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicB});

        const declined = await asClinic(staffB, "/decline", {_id: atB!._id.toString(), reason: "We do not place implants."});
        expect(declined.body.status).toBe("declined");
        expect((await Media.findById(opg._id))!.sharedWithCompanies.map(String)).toEqual([clinicA.toString()]);
        // Nor does it keep the file names on its request (DT-35).
        expect((await asClinic(staffB, "/single", {_id: atB!._id.toString()})).body.files).toBeUndefined();
        expect(mail.sent.at(-1)).toMatchObject({kind: "declined"});
        expect((await asClinic(staffB, "/requestInfo", {_id: atB!._id.toString(), kinds: ["cbct"]})).body.error_code).toBe("inquiry_invalid_status");
    }));

    it("keeps X-rays out of the request list; the request's own read returns them (SEC-06)", () => acrossCompanies(async () => {
        const opg = await upload("opg.jpg");
        const {body} = await sendRequest({files: [opg._id.toString()]});
        const atA = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicA});

        const listed = await request(app).post("/api/dentalClinic/clinicInquiry").set(callerHeader(staffA)).send({limit: 10, offset: 0});
        expect(listed.body.data).toHaveLength(1);
        expect(listed.body.data[0].files).toBeUndefined();

        const opened = await asClinic(staffA, "/single", {_id: atA!._id.toString()});
        expect(opened.body.files).toHaveLength(1);
    }));

    it("keeps a thread with unread counts on both sides", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const atA = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicA});
        const id = atA!._id.toString();

        const sent = await request(app).post("/api/dentalClinic/clinicInquiry/sendMessage").set(callerHeader(staffA)).field("_id", id).field("body", "Buongiorno Giulia!");
        expect(sent.status).toBe(200);
        expect((await ClinicInquiry.findById(id))).toMatchObject({unreadForPatient: 1, status: "in_review"});
        expect(mail.sent.at(-1)).toMatchObject({kind: "clinicMessage"});

        const thread = await asPatient("/thread", {inquiry: id});
        expect(thread.body.data).toEqual([expect.objectContaining({from: "clinic", body: "Buongiorno Giulia!"})]);
        expect((await ClinicInquiry.findById(id))!.unreadForPatient).toBe(0);

        await asPatient("/message", {inquiry: id, body: "Grazie, when can I come?"});
        expect((await ClinicInquiry.findById(id))!.unreadForClinic).toBe(1);
        const staffThread = await asClinic(staffA, "/thread", {_id: id});
        expect(staffThread.body.data.map((message: {from: string}) => message.from)).toEqual(["clinic", "patient"]);
        expect((await ClinicInquiry.findById(id))!.unreadForClinic).toBe(0);
    }));

    it("lets the patient withdraw from one clinic and lists the request with each clinic's status", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const atB = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicB});
        expect((await asPatient("/withdraw", {inquiry: atB!._id.toString()})).body.data.status).toBe("withdrawn");
        // The history names the patient who withdrew, not "System" (TD-B293).
        const withdrawal = await AuditLog.findOne({documentId: atB!._id, action: "UPDATE", "diff.status.to": "withdrawn"}).lean();
        expect(String(withdrawal?.actorId)).toBe(accountId.toString());

        const cases = await asPatient("/cases", {});
        expect(cases.body.data).toHaveLength(1);
        expect(cases.body.data[0].treatmentsWanted).toEqual(["implant", "crown"]);
        expect(cases.body.data[0].inquiries.map((inquiry: {status: string}) => inquiry.status).sort()).toEqual(["new", "withdrawn"]);
        expect((await asPatient("/cases", {}, otherAccountId)).body.data).toEqual([]);
    }));
});

describe("leads the clinic enters itself", {timeout: 60000}, () => {
    it("records a phone lead with its contact visible", () => acrossCompanies(async () => {
        const created = await request(app).put("/api/dentalClinic/clinicInquiry").set(callerHeader(staffA)).send({
            contact: {firstName: "Marco", lastName: "Rossi", phone: "+39 333 111 2222", preferredLanguage: "it-IT"},
            source: "phone",
            treatmentsWanted: ["all_on_x"],
        });
        expect(created.status).toBe(200);
        expect(created.body).toMatchObject({status: "new", source: "phone", contactShared: true, contact: {lastName: "Rossi", phone: "+39 333 111 2222"}});
        const converted = await asClinic(staffA, "/convert", {_id: created.body._id});
        expect(converted.body.status).toBe("converted");
        expect(await Patient.countDocuments({company: clinicA, lastName: "Rossi"})).toBe(1);
    }));
});

describe("what a clinic the patient has not chosen can see (Round 1)", {timeout: 60000}, () => {
    const historyOf = (caller: TestCaller, id: string) => request(app)
        .get(`/api/auxiliary/auditLog/document?collectionName=clinicinquiries&documentId=${id}`)
        .set(callerHeader(caller));
    const questionnaire = {version: "2026-10", answers: [{question: "diabetes", answer: "no"}], signedName: "Giulia Bianchi", submittedAt: new Date()};

    it("keeps the patient's name and email out of the request's history until they share their contact (DT-01)", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const atA = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicA});
        const id = atA!._id.toString();

        const masked = await historyOf(staffA, id);
        expect(masked.status).toBe(200);
        const created = masked.body.entries.find((entry: {action: string}) => entry.action === "CREATE");
        expect(created.actor).toEqual({id: "", displayName: "Patient"});
        expect(created.changes.map((change: {field: string}) => change.field)).not.toContain("contact");
        for (const secret of ["Bianchi", "giulia@example.com", accountId.toString()]) expect(JSON.stringify(masked.body)).not.toContain(secret);

        await asPatient("/shareContact", {inquiry: id});
        const shared = await historyOf(staffA, id);
        expect(shared.body.entries.at(-1).actor.displayName).toBe("Giulia Bianchi");
        expect(JSON.stringify(shared.body)).toContain("giulia@example.com");
    }));

    it("masks the questionnaire's signature like the last name (DT-02)", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const atA = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicA});
        atA!.set("medicalHistory", questionnaire);
        await atA!.save();

        const opened = await asClinic(staffA, "/single", {_id: atA!._id.toString()});
        expect(opened.body.medicalHistory.signedName).toBe("Giulia B.");
        await asPatient("/shareContact", {inquiry: atA!._id.toString()});
        expect((await asClinic(staffA, "/single", {_id: atA!._id.toString()})).body.medicalHistory.signedName).toBe("Giulia Bianchi");
    }));

    it("gives back the files sent in chat and the medical history when it declines (DT-08, DT-09)", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const atB = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicB});
        atB!.set("medicalHistory", questionnaire);
        await atB!.save();
        const photo = await upload("smile.jpg");
        const sent = await asPatient("/message", {inquiry: atB!._id.toString(), body: "A photo of my teeth.", attachments: [photo._id.toString()]});
        expect(sent.body).toEqual({data: {sent: true}});
        expect((await Media.findById(photo._id))!.sharedWithCompanies.map(String)).toEqual([clinicB.toString()]);

        expect((await asClinic(staffB, "/decline", {_id: atB!._id.toString()})).body.status).toBe("declined");
        expect((await Media.findById(photo._id))!.sharedWithCompanies).toEqual([]);
        expect((await ClinicInquiry.findById(atB!._id))!.medicalHistory).toBeUndefined();
    }));
});

describe("answering what the clinic asked for, and who hears about it (dental Round 2)", {timeout: 60000}, () => {
    it("lets an upload answer only the ask it was sent for, never the medical history, and a reply answer 'other' (DT-07)", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const atA = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicA});
        const id = atA!._id.toString();
        await asClinic(staffA, "/requestInfo", {_id: id, kinds: ["opg", "medical_history", "other"]});

        const opg = await upload("opg.jpg");
        await asPatient("/attach", {inquiry: id, files: [opg._id.toString()], fulfils: ["opg", "medical_history"]});
        const open = () => ClinicInquiry.findById(id).then((inquiry) => inquiry!.infoRequests.filter((request) => !request.fulfilledAt).map((request) => request.kind).sort());
        expect(await open()).toEqual(["medical_history", "other"]);

        await asPatient("/message", {inquiry: id, body: "My dentist at home said the bridge is loose."});
        expect(await open()).toEqual(["medical_history"]);
        expect((await ClinicInquiry.findById(id))!.status).toBe("info_requested");
    }));

    it("alerts the clinic's admins when nobody is set to hear about requests (DT-11)", () => acrossCompanies(async () => {
        const adminRole = new ObjectId();
        const owner = new ObjectId();
        await Role.collection.insertOne({_id: adminRole, name: "General Administrator", slug: "company 0:reserved:general_administrator", company: clinicA, isAdmin: true, permissions: []});
        await User.collection.deleteMany({_id: owner});
        await User.collection.insertOne({_id: owner, username: "owner@clinic.example", companies: [clinicA], roles: [{_id: new ObjectId(), company: clinicA, roles: [adminRole], active: "active"}]});
        expect(await clinicAlertReceivers(clinicA, [])).toEqual([owner.toString()]);
        const listed = new ObjectId();
        expect(await clinicAlertReceivers(clinicA, [listed])).toEqual([listed.toString()]);
    }));
});

describe("the request inbox (dental Round 3)", {timeout: 60000}, () => {
    it("lists a tab's statuses only, and dates when each unanswered request should be answered (LV-07)", () => acrossCompanies(async () => {
        const {body} = await sendRequest();
        const atA = await ClinicInquiry.findOne({requestGroup: body.data.requestGroup, company: clinicA});
        const list = (tab?: string) => request(app).post("/api/dentalClinic/clinicInquiry").set(callerHeader(staffA)).send({limit: 10, offset: 0, ...(tab ? {tab} : {})});

        const needsAnswer = await list("needsAnswer");
        expect(needsAnswer.body.total).toBe(1);
        expect(needsAnswer.body.data[0].answerBy).toBeTruthy();
        expect((await list("quoted")).body.total).toBe(0);
        expect((await list("nonsense")).body.error_code).toBe("form_not_correct");

        await asClinic(staffA, "/decline", {_id: atA!._id.toString()});
        expect((await list("needsAnswer")).body.total).toBe(0);
        const closed = await list("closed");
        expect(closed.body.total).toBe(1);
        expect(closed.body.data[0].answerBy).toBeUndefined();
    }));
});
