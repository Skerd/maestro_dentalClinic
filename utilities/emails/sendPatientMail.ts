import * as fs from "fs";
import * as path from "path";
import {CLIENT_SIDE, CONSTANTS, EMAIL} from "@coreModule/environment";
import {applyPlaceholders, loadEmailStrings} from "@coreModule/utilities/emails/emailLocale";
import {
    ctaButtonHtml,
    currentYear,
    escapeHtml,
    layoutStrings,
    localized,
    pushRow,
    summaryCardHtml,
    type SummaryRow,
} from "@coreModule/utilities/emails/emailLayout";
import {sendMail} from "@coreModule/utilities/emails/mailDeliveryService";

const LOCALES_ROOT = path.join(__dirname, "static", "locales");
const TEMPLATE_DIR = path.join(__dirname, "templates", "patient");

export type PatientMessageKind = "requested" | "confirmed" | "rescheduled" | "cancelled" | "reminder" | "visitCompleted";

/** Copy suffix per kind: `subject{X}`, `heading{X}`, `preheader{X}`, `intro{X}`, `closing{X}`. */
const KIND_SUFFIX: Record<PatientMessageKind, string> = {
    requested: "Requested",
    confirmed: "Confirmed",
    rescheduled: "Rescheduled",
    cancelled: "Cancelled",
    reminder: "Reminder",
    visitCompleted: "VisitCompleted",
};

export type PatientMessage = {
    kind: PatientMessageKind;
    companyId: string;
    companyName: string;
    languageCode: string;
    email: string;
    fullName: string;
    number: string;
    /** Already formatted in the location's timezone. */
    when: string;
    practitionerName: string;
    location: string;
    /** Only when the clinic lets messages name the treatment. */
    serviceName?: string;
    /** The location's phone, for "call the clinic" (DS-25). */
    locationPhone?: string;
    /** Who cancelled: the clinic's cancellation says so, as staff's reason is internal (DS-26). */
    cancelledBy?: "patient" | "staff";
    /** The clinic's booking page: a cancelled visit's next step is a new booking (DS-26). */
    bookAgainUrl?: string;
    manageToken: string;
    /** The manage page on the clinic's own site; the token is appended. */
    manageUrl: string;
    /** The patient's account on the portal apex, for an appointment booked signed in (their account lists it, D178). */
    accountUrl?: string;
};

function stringsFor(languageCode: string) {
    return loadEmailStrings(["patient"], languageCode || CONSTANTS.DEFAULT_LANGUAGE || "en-US", LOCALES_ROOT);
}

function readTemplate(filename: string): string {
    return fs.readFileSync(path.join(TEMPLATE_DIR, filename), "utf8");
}

function manageUrl(data: Pick<PatientMessage, "manageUrl" | "manageToken">): string {
    return `${data.manageUrl}?token=${encodeURIComponent(data.manageToken)}`;
}

/**
 * Sends an appointment email to the patient over the company's SMTP, in the same
 * shell as the property-management client emails. Does nothing when email is off.
 */
export async function sendPatientMail(data: PatientMessage): Promise<void> {
    if (!EMAIL.ENABLED) return;
    const pageName = CLIENT_SIDE.NAME ?? "";
    const strings = stringsFor(data.languageCode);
    const loc = strings as Record<string, string>;
    const suffix = KIND_SUFFIX[data.kind];
    // Rescheduled mail ends like a confirmation: the appointment stands at the new time.
    const closingKey = data.kind === "rescheduled" ? "closingConfirmed" : `closing${suffix}`;

    const rows: SummaryRow[] = [];
    pushRow(rows, loc.labelNumber, data.number);
    pushRow(rows, loc.labelWhen, data.when);
    pushRow(rows, loc.labelWith, data.practitionerName);
    pushRow(rows, loc.labelWhere, data.location);
    pushRow(rows, loc.labelWhat, data.serviceName);
    pushRow(rows, loc.labelPhone, data.locationPhone);

    // A cancelled visit leads to a new booking, a finished one to a review (on its manage page), the rest to the visit.
    const cta = data.kind === "cancelled"
        ? (data.bookAgainUrl ? ctaButtonHtml(loc.bookAgainLinkText ?? "", data.bookAgainUrl, loc.fallbackLabel ?? "") : "")
        : ctaButtonHtml(loc[data.kind === "visitCompleted" ? "reviewLinkText" : "manageLinkText"] ?? "", manageUrl(data), loc.fallbackLabel ?? "");
    const bodyInner = applyPlaceholders(readTemplate("body.html"), {
        intro: loc[data.kind === "cancelled" && data.cancelledBy === "staff" ? "introCancelledByClinic" : `intro${suffix}`] ?? "",
        detailsSummary: summaryCardHtml(loc.summaryTitle ?? "", rows),
        cta,
        closing: loc[closingKey] ?? "",
        account: data.accountUrl
            ? applyPlaceholders(readTemplate("account.html"), {
                accountNote: loc.accountNote ?? "",
                accountUrl: escapeHtml(data.accountUrl),
                accountLinkText: localized(strings, "accountLinkText", {pageName}),
            })
            : "",
    });

    let html = applyPlaceholders(readTemplate("patient.html"), layoutStrings(strings, `heading${suffix}`, `preheader${suffix}`));
    html = applyPlaceholders(html, {
        greeting: localized(strings, "greeting", {fullName: escapeHtml(data.fullName)}),
        bodyInner,
        // The clinic's own email: its name heads it, not the platform's (DS-32).
        brandName: escapeHtml(data.companyName),
        companyName: escapeHtml(data.companyName),
        pageName,
        year: currentYear(),
    });
    const subject = applyPlaceholders(loc[`subject${suffix}`] ?? "", {number: data.number, companyName: data.companyName});

    await sendMail(data.companyId, {to: data.email, subject, html});
}

/** The reminder as a short text message: when, where, with whom, and the link. */
export function patientSmsText(data: PatientMessage): string {
    return localized(stringsFor(data.languageCode), "smsReminder", {
        companyName: data.companyName,
        when: data.when,
        practitionerName: data.practitionerName,
        manageUrl: manageUrl(data),
    });
}

export type InquiryMessageKind = "requestSent" | "infoRequested" | "clinicMessage" | "declined" | "quoteReceived" | "planAccepted" | "depositPaid" | "tripPlanned" | "quoteExpiring" | "tripChanged" | "historyRequested";

/** Copy suffix per kind: `subject{X}`, `heading{X}`, `preheader{X}`, `intro{X}`, `closing{X}`. */
const INQUIRY_KIND_SUFFIX: Record<InquiryMessageKind, string> = {
    requestSent: "RequestSent",
    infoRequested: "InfoRequested",
    clinicMessage: "ClinicMessage",
    declined: "Declined",
    quoteReceived: "QuoteReceived",
    planAccepted: "PlanAccepted",
    depositPaid: "DepositPaid",
    tripPlanned: "TripPlanned",
    quoteExpiring: "QuoteExpiring",
    tripChanged: "TripChanged",
    historyRequested: "HistoryRequested",
};

export type InquiryMessage = {
    kind: InquiryMessageKind;
    /** Whose SMTP sends it: the clinic, or the platform for a request to several clinics. */
    senderCompanyId: string;
    /** The clinic named in the subject, or the platform for a request to several. */
    companyName: string;
    languageCode: string;
    email: string;
    fullName: string;
    /** The clinic's reference; absent on the confirmation of a request to several clinics. */
    number?: string;
    clinics?: string[];
    /** Info request kinds, as `infoKind.<kind>` keys resolve them. */
    requested?: string[];
    note?: string;
    /** The patient's case on the portal; for `historyRequested`, the questionnaire link on the clinic's site. */
    caseUrl: string;
};

/**
 * Sends an estimate-request email to a portal patient. Health details stay out of it: the
 * patient reads the clinic's message and files on the portal, behind their login.
 */
export async function sendInquiryMail(data: InquiryMessage): Promise<void> {
    if (!EMAIL.ENABLED) return;
    const pageName = CLIENT_SIDE.NAME ?? "";
    const strings = stringsFor(data.languageCode);
    const loc = strings as Record<string, string>;
    const suffix = INQUIRY_KIND_SUFFIX[data.kind];

    const rows: SummaryRow[] = [];
    pushRow(rows, loc.labelReference, data.number);
    pushRow(rows, loc.labelClinics, data.clinics?.join(", "));
    pushRow(rows, loc.labelRequested, data.requested?.map((kind) => loc[`infoKind.${kind}`] ?? kind).join(", "));
    pushRow(rows, loc.labelNote, data.note);

    const bodyInner = applyPlaceholders(readTemplate("body.html"), {
        intro: localized(strings, `intro${suffix}`, {companyName: escapeHtml(data.companyName)}),
        detailsSummary: rows.length ? summaryCardHtml(loc.summaryTitleInquiry ?? "", rows) : "",
        // A kind with its own button text says what the link opens (the questionnaire, TD-B295); the rest open the case.
        cta: ctaButtonHtml(loc[`cta${suffix}`] ?? loc.caseLinkText ?? "", data.caseUrl, loc.fallbackLabel ?? ""),
        closing: loc[`closing${suffix}`] ?? "",
        // The button already opens the case in the patient's account.
        account: "",
    });

    let html = applyPlaceholders(
        readTemplate("patient.html"),
        layoutStrings({...strings, footerNote: loc.footerNoteInquiry ?? ""}, `heading${suffix}`, `preheader${suffix}`),
    );
    html = applyPlaceholders(html, {
        greeting: localized(strings, "greeting", {fullName: escapeHtml(data.fullName)}),
        bodyInner,
        companyName: escapeHtml(data.companyName),
        // Estimate-request emails keep the platform heading them, as before: a request can go to several clinics.
        brandName: pageName,
        pageName,
        year: currentYear(),
    });
    const subject = applyPlaceholders(loc[`subject${suffix}`] ?? "", {number: data.number ?? "", companyName: data.companyName});

    await sendMail(data.senderCompanyId, {to: data.email, subject, html});
}
