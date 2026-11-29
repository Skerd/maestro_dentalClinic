import {describe, expect, it, vi} from "vitest";
import {ObjectId} from "mongodb";

vi.hoisted(() => {
    process.env.SINFONIA_CLIENT_URLS = "core=http://panel.example.test:5211,portal=http://portal.example.test:5212";
});

import {patientCaseUrl} from "@dentalClinicModule/utilities/services/inquiryNotify";

// TD-B296: a request sent from a clinic's own site is followed up there, with the clinic's brand and the session the
// patient signed in with; a request from the portal stays on the portal.
describe("the case link in request emails", () => {
    it("opens the case on the portal for a request sent from the portal", () => {
        expect(patientCaseUrl("group-1")).toBe("http://portal.example.test:5212/account?case=group-1");
    });

    it("opens the case on the clinic's own site for a request sent from there", () => {
        expect(patientCaseUrl("group-1", {_id: new ObjectId(), siteSlug: "perla-dent"})).toBe("http://perla-dent.portal.example.test:5212/account?case=group-1");
    });
});
