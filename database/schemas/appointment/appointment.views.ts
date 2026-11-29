import type {ViewConfig} from "armonia/src/modules/core/api/auxiliary/private/viewConfig";
import {lifecycleSheetGroup} from "@coreModule/database/schemas/shared/lifecycleSheetGroup";
import {PATIENT_LANGUAGES} from "armonia/src/modules/dentalClinic/constants";
import {
    APPOINTMENT_NOTE_MAX,
    APPOINTMENT_PATIENT_NAME_MAX,
    APPOINTMENT_PATIENT_PHONE_MAX,
} from "armonia/src/modules/dentalClinic/api/dentalClinic/private/appointment/appointment.constants";

const API_URL = "/api/dentalClinic/appointment";

export const appointmentSheetView: ViewConfig = {
    model: "appointments",
    viewType: "sheet",
    sheetWidget: "#AppointmentSheetView",
    accessModel: "appointments",
    apiUrl: API_URL,
    header: {
        titleField: "number",
        subtitleKey: "appointmentSubtitle",
        showCloseButton: true,
    },
    nodes: [
        {
            render: "#SheetGroup",
            props: {title: "overview"},
            children: [
                {
                    render: "#SheetGrid",
                    props: {columns: 3},
                    children: [
                        {
                            render: "#DisplayCard",
                            permissions: {read: "status"},
                            field: {
                                name: "status",
                                widget: "#DisplayCard",
                                label: "status",
                                widgetProps: {
                                    icon: "#IconStatusChange",
                                    type: "enum",
                                    languageKeyCategory: "statusValues",
                                },
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "startAt"},
                            field: {
                                name: "startAt",
                                widget: "#DisplayCard",
                                label: "startAt",
                                widgetProps: {
                                    icon: "#IconCalendarEvent",
                                    type: "dateTime",
                                },
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "endAt"},
                            field: {
                                name: "endAt",
                                widget: "#DisplayCard",
                                label: "endAt",
                                widgetProps: {
                                    icon: "#IconCalendarEvent",
                                    type: "dateTime",
                                },
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "service"},
                            field: {
                                name: "service.name",
                                widget: "#DisplayCard",
                                label: "service",
                                widgetProps: {icon: "#IconDental"},
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "practitioner"},
                            field: {
                                name: "practitioner.displayName",
                                widget: "#DisplayCard",
                                label: "practitioner",
                                widgetProps: {icon: "#IconStethoscope"},
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "location"},
                            field: {
                                name: "location.name",
                                widget: "#DisplayCard",
                                label: "location",
                                widgetProps: {icon: "#IconMapPin"},
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "source"},
                            field: {
                                name: "source",
                                widget: "#DisplayCard",
                                label: "source",
                                widgetProps: {
                                    icon: "#IconWorld",
                                    type: "enum",
                                    languageKeyCategory: "sourceValues",
                                },
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "patientRecord"},
                            dependent: "patientRecord.number",
                            // The folder by the patient's name, opening it (LV-03), not by its number.
                            field: {
                                name: "patientRecord.number",
                                widget: "#DisplayCard",
                                label: "patientRecord",
                                widgetProps: {
                                    icon: "#IconFolder",
                                    valuePath: ["patientRecord.firstName", "patientRecord.lastName"],
                                    joinSeparator: " ",
                                    linkedRefPath: "patientRecord",
                                    linkedSheetModel: "patients",
                                    linkedSheetWidget: "#PatientSheetView",
                                    linkedSheetEntityProp: "patient",
                                },
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "customer"},
                            dependent: "customer.name",
                            field: {
                                name: "customer.name",
                                widget: "#DisplayCard",
                                label: "customer",
                                widgetProps: {icon: "#IconUser"},
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "rescheduleCount"},
                            dependent: "rescheduleCount",
                            field: {
                                name: "rescheduleCount",
                                widget: "#DisplayCard",
                                label: "rescheduleCount",
                                widgetProps: {
                                    icon: "#IconCalendarRepeat",
                                    type: "number",
                                },
                            },
                        },
                    ],
                },
            ],
        },
        {
            render: "#SheetGroup",
            props: {title: "patient"},
            permissions: {read: "patient"},
            children: [
                {
                    render: "#SheetGrid",
                    props: {columns: 2},
                    children: [
                        {
                            render: "#DisplayCard",
                            permissions: {read: "patient"},
                            field: {
                                name: "patient.firstName",
                                widget: "#DisplayCard",
                                label: "firstName",
                                widgetProps: {icon: "#IconUser"},
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "patient"},
                            field: {
                                name: "patient.lastName",
                                widget: "#DisplayCard",
                                label: "lastName",
                                widgetProps: {icon: "#IconUser"},
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "patient"},
                            field: {
                                name: "patient.email",
                                widget: "#DisplayCard",
                                label: "email",
                                widgetProps: {icon: "#IconMail"},
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "patient"},
                            field: {
                                name: "patient.phone",
                                widget: "#DisplayCard",
                                label: "phone",
                                widgetProps: {icon: "#Phone"},
                            },
                        },
                    ],
                },
                {
                    render: "#DisplayCard",
                    permissions: {read: "note"},
                    dependent: "note",
                    field: {
                        name: "note",
                        widget: "#DisplayCard",
                        label: "note",
                        widgetProps: {icon: "#IconNotes"},
                    },
                },
            ],
        },
        {
            render: "#SheetGroup",
            props: {title: "booked"},
            permissions: {read: "snapshot"},
            children: [
                {
                    render: "#SheetGrid",
                    props: {columns: 3},
                    children: [
                        {
                            render: "#DisplayCard",
                            permissions: {read: "snapshot"},
                            field: {
                                name: "snapshot.durationMinutes",
                                widget: "#DisplayCard",
                                label: "durationMinutes",
                                widgetProps: {
                                    icon: "#IconClock",
                                    type: "number",
                                },
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "snapshot"},
                            // Free and on-request treatments have no price, and show none.
                            dependent: "snapshot.price",
                            field: {
                                name: "snapshot.price",
                                widget: "#DisplayCard",
                                label: "price",
                                widgetProps: {
                                    icon: "#IconCash",
                                    format: "locale",
                                    // The currency the booking was priced in, never the clinic's current one (UX-07).
                                    valuePath: ["currency.symbol", "snapshot.price"],
                                    // The amount opens its currency (UX-07).
                                    linkedRefPath: "currency",
                                    linkedSheetModel: "currencies",
                                    linkedSheetWidget: "#CurrencySheetView",
                                    linkedSheetEntityProp: "currency",
                                    joinSeparator: " ",
                                    type: "currency",
                                },
                            },
                        },
                        {
                            render: "#DisplayCard",
                            permissions: {read: "consent"},
                            dependent: "consent.version",
                            field: {
                                name: "consent.version",
                                widget: "#DisplayCard",
                                label: "consentVersion",
                                widgetProps: {icon: "#IconShieldCheck"},
                            },
                        },
                    ],
                },
            ],
        },
        {
            // Cards or one line each, the reader's choice (remembered per list).
            render: "#ReferencesViewModeScope",
            props: {storageKey: "dentalClinic.appointment.sheet.timeline.listDisplay", defaultMode: "compact"},
            children: [
                {
                    render: "#SheetGroup",
                    props: {title: "timeline", titleActions: "#ReferencesViewModeToggle", defaultOpen: false},
                    dependent: "timeline",
                    permissions: {read: "timeline"},
                    children: [
                        {
                            render: "div",
                            props: {className: "rounded-lg bg-muted/30 border border-border/50"},
                            children: [
                                {
                                    render: "#SheetEmbeddedItemsList",
                                    permissions: {read: "timeline"},
                                    field: {
                                        name: "timeline",
                                        widget: "#SheetEmbeddedItemsList",
                                        widgetProps: {
                                            pageSize: 6,
                                            entityCards: true,
                                            columns: 2,
                                            sortField: "at",
                                            // What happened, the visit's time it names (booked for / moved from → to), when, then who did it (DS-14).
                                            compactSummaryFields: ["event", "note", "at", "by"],
                                            compactSummaryJoinSeparator: " · ",
                                            fields: [
                                                {name: "event", type: "text", languageKeyCategory: "timelineEvent", labelKey: "event", className: "text-sm font-medium", icon: "#IconHistory"},
                                                {name: "at", type: "text", format: "dateTime", labelKey: "at", className: "text-sm", icon: "#IconClock"},
                                                {name: "note", type: "text", labelKey: "note", className: "text-sm", icon: "#IconNotes"},
                                                {name: "by", type: "text", valuePath: ["name", "surname"], joinSeparator: " ", labelKey: "by", className: "text-sm", icon: "#IconUser"},
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
        },
        lifecycleSheetGroup,
    ],
};

/** Staff booking (phone, front desk). Immutable after create — every change is an action. */
export const appointmentCreateFormView: ViewConfig = {
    model: "appointments",
    viewType: "form",
    viewMode: "create",
    accessModel: "appointments",
    apiUrl: API_URL,
    method: "PUT",
    nodes: [
        {
            render: "#TitleWithCollapse",
            props: {title: "form.visitSectionTitle"},
            children: [
                {
                    render: "#FormGrid",
                    props: {columns: 2},
                    children: [
                        {
                            render: "#Field",
                            field: {
                                name: "service",
                                widget: "#ApiSelect",
                                label: "form.serviceLabel",
                                placeholder: "form.servicePlaceholder",
                                required: true,
                                widgetProps: {
                                    apiUrl: "/api/dentalClinic/clinicService/select",
                                    pageSize: 50,
                                    normalizeEmptyToUndefined: true,
                                    cascadeClearFormFields: ["practitioner"],
                                },
                            },
                        },
                        {
                            render: "#Field",
                            field: {
                                name: "location",
                                widget: "#ApiSelect",
                                label: "form.locationLabel",
                                placeholder: "form.locationPlaceholder",
                                required: true,
                                widgetProps: {
                                    apiUrl: "/api/dentalClinic/clinicLocation/select",
                                    pageSize: 50,
                                    normalizeEmptyToUndefined: true,
                                    cascadeClearFormFields: ["practitioner"],
                                },
                            },
                        },
                        {
                            render: "#Field",
                            field: {
                                name: "practitioner",
                                widget: "#ApiSelect",
                                label: "form.practitionerLabel",
                                placeholder: "form.practitionerPlaceholder",
                                required: true,
                                widgetProps: {
                                    apiUrl: "/api/dentalClinic/practitioner/select",
                                    pageSize: 50,
                                    normalizeEmptyToUndefined: true,
                                    postBodyFromFormFields: [
                                        {
                                            field: "service",
                                            paramName: "service",
                                        },
                                        {
                                            field: "location",
                                            paramName: "location",
                                        },
                                    ],
                                    enableWhenFormFieldsNonEmpty: [
                                        "service",
                                        "location",
                                    ],
                                },
                            },
                        },
                        {
                            render: "#Field",
                            field: {
                                name: "date",
                                widget: "#DateInput",
                                label: "form.dateLabel",
                                required: true,
                                widgetProps: {valueFormat: "YYYY-MM-DD"},
                            },
                        },
                        {
                            render: "#Field",
                            field: {
                                name: "time",
                                widget: "#DateInput",
                                label: "form.timeLabel",
                                required: true,
                                widgetProps: {
                                    valueFormat: "HH:mm",
                                    timeOnly: true,
                                },
                            },
                        },
                    ],
                },
                {render: "#FormAlert", props: {message: "form.localTimeHint"}},
                {
                    // The confirm step for an emergency or a visit recorded afterwards (TD-B294, D209).
                    render: "#Field",
                    field: {
                        name: "outsideHours",
                        widget: "#Switch",
                        label: "form.outsideHoursLabel",
                        description: "form.outsideHoursDescription",
                    },
                },
            ],
        },
        {
            render: "#TitleWithCollapse",
            props: {title: "form.patientSectionTitle"},
            children: [
                {
                    render: "#FormGrid",
                    props: {columns: 2},
                    children: [
                        {
                            render: "#Field",
                            field: {
                                name: "patientRecord",
                                widget: "#ApiSelect",
                                label: "form.patientRecordLabel",
                                placeholder: "form.patientRecordPlaceholder",
                                description: "form.patientRecordDescription",
                                widgetProps: {
                                    apiUrl: "/api/dentalClinic/patient/select",
                                    pageSize: 50,
                                    normalizeEmptyToUndefined: true,
                                },
                            },
                        },
                    ],
                },
                {
                    // A picked folder supplies the contact; the new-patient fields show only without one (UX-05).
                    render: "#FormWhenFieldValueIn",
                    props: {
                        watchField: "patientRecord",
                        whenValues: [""],
                        clearFields: ["patient.firstName", "patient.lastName", "patient.email", "patient.phone"],
                    },
                    children: [
                        {
                            render: "#FormGrid",
                            props: {columns: 2},
                            children: [
                                {
                                    render: "#Field",
                                    field: {
                                        name: "patient.firstName",
                                        widget: "#Input",
                                        label: "form.firstNameLabel",
                                        placeholder: "form.firstNamePlaceholder",
                                        required: true,
                                        widgetProps: {
                                            maxLength: APPOINTMENT_PATIENT_NAME_MAX,
                                        },
                                    },
                                },
                                {
                                    render: "#Field",
                                    field: {
                                        name: "patient.lastName",
                                        widget: "#Input",
                                        label: "form.lastNameLabel",
                                        placeholder: "form.lastNamePlaceholder",
                                        required: true,
                                        widgetProps: {
                                            maxLength: APPOINTMENT_PATIENT_NAME_MAX,
                                        },
                                    },
                                },
                                {
                                    render: "#Field",
                                    field: {
                                        name: "patient.email",
                                        widget: "#Input",
                                        label: "form.emailLabel",
                                        placeholder: "form.emailPlaceholder",
                                        required: true,
                                        widgetProps: {type: "email"},
                                    },
                                },
                                {
                                    render: "#Field",
                                    field: {
                                        name: "patient.phone",
                                        widget: "#Input",
                                        label: "form.phoneLabel",
                                        placeholder: "form.phonePlaceholder",
                                        required: true,
                                        widgetProps: {
                                            maxLength: APPOINTMENT_PATIENT_PHONE_MAX,
                                        },
                                    },
                                },
                                {
                                    render: "#Field",
                                    field: {
                                        name: "patientLanguage",
                                        widget: "#Select",
                                        label: "form.patientLanguageLabel",
                                        placeholder: "form.patientLanguagePlaceholder",
                                        widgetProps: {options: PATIENT_LANGUAGES.map((value) => ({value, label: `form.language.${value}`}))},
                                    },
                                },
                            ],
                        },
                    ],
                },
                {
                    render: "#Field",
                    field: {
                        name: "note",
                        widget: "#Textarea",
                        label: "form.noteLabel",
                        placeholder: "form.notePlaceholder",
                        widgetProps: {rows: 3, maxLength: APPOINTMENT_NOTE_MAX},
                    },
                },
                {render: "#FormAlert", props: {message: "form.noteHint"}},
            ],
        },
    ],
};

export const appointmentViews: ViewConfig[] = [
    appointmentSheetView,
    appointmentCreateFormView,
];
