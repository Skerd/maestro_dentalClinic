import notificationTexts from "armonia/src/modules/dentalClinic/helpers/static/notificationTypes/en_US.json";
import {beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {ObjectId} from "mongodb";
import type {createAndPushNotification} from "@coreModule/domain/notifications/notificationDomainService";

const mocks = vi.hoisted(() => ({createAndPush: vi.fn<Parameters<typeof createAndPushNotification>, Promise<object>>()}));

// The notification itself is recorded, not stored or pushed.
vi.mock("@coreModule/domain/notifications/notificationDomainService", () => ({createAndPushNotification: mocks.createAndPush}));
// The receiver reads German; no database here.
vi.mock("@coreModule/database/schemas/user/user.service", () => ({userService: {findById: async () => ({preferredLanguage: "de-CH"})}}));

import {notificationEventBus} from "@coreModule/domain/notifications/notificationEventBus";
import {registerDentalClinicNotificationHandlers} from "@dentalClinicModule/domain/notifications/dentalClinicNotificationHandlers";
import {NotificationEventCodes} from "@dentalClinicModule/domain/notifications/notificationEventCodes";

const companyId = new ObjectId().toString();
const receiver = new ObjectId().toString();

async function paramsOf(code: string, payload: Record<string, unknown>) {
    mocks.createAndPush.mockReset().mockResolvedValue({});
    notificationEventBus.emit(code, {code, receiverIds: [receiver], payload: {companyId, ...payload}});
    await vi.waitFor(() => expect(mocks.createAndPush).toHaveBeenCalledTimes(1));
    return mocks.createAndPush.mock.calls[0][0].params;
}

beforeAll(() => {
    registerDentalClinicNotificationHandlers();
});

beforeEach(() => {
    mocks.createAndPush.mockReset().mockResolvedValue({});
});

// TD-B173: clinic alerts stored only English text, so they were neither translated nor listed to turn off.
describe("dentalClinic alerts carry their message values (D117)", () => {
    it("names the reference and, for an appointment, its time", async () => {
        expect(await paramsOf(NotificationEventCodes.APPOINTMENT_NEW, {appointmentId: "a1", number: "AP-1", when: "1 Dec 2026, 09:00"}))
            .toEqual({number: "AP-1", when: "1 Dec 2026, 09:00"});
        expect(await paramsOf(NotificationEventCodes.INQUIRY_NEW, {inquiryId: "i1", number: "IQ-1"})).toEqual({number: "IQ-1"});
    });

    it("writes the time in the receiver's language, not in that of whoever caused the alert (DS-30)", async () => {
        const params = await paramsOf(NotificationEventCodes.APPOINTMENT_RESCHEDULED, {
            appointmentId: "a1", number: "AP-1", startAt: "2026-12-01T08:00:00.000Z", timeZone: "Europe/Zurich", when: "Tuesday, December 1, 2026 at 9:00 AM",
        });
        expect(params).toEqual({number: "AP-1", when: new Intl.DateTimeFormat("de-CH", {timeZone: "Europe/Zurich", dateStyle: "full", timeStyle: "short"}).format(new Date("2026-12-01T08:00:00.000Z"))});
        expect(params?.when).toContain("Dezember");
    });

    it("counts the visits waiting to be closed", async () => {
        expect(await paramsOf(NotificationEventCodes.APPOINTMENTS_TO_CLOSE, {count: 3})).toEqual({number: "", count: "3"});
    });

    it("has a message and title for every code in the shared texts (D128)", () => {
        const codes: Record<string, {title?: string; message?: string}> = notificationTexts.dentalClinic.codes;
        for (const code of Object.values(NotificationEventCodes)) {
            expect(codes[code]?.title, code).toBeTruthy();
            expect(codes[code]?.message, code).toBeTruthy();
        }
    });
});
