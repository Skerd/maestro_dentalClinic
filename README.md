# dentalClinic Module (Maestro)

Server-side implementation of the Arpeggio dental clinic domain: Mongoose models, the availability engine, booking and lifecycle services, HTTP routes, reminders, data retention, emails and DTO mappers.

Contracts (types, schema-defs, validators) live in **armonia** at `armonia/src/modules/dentalClinic/`. This module implements the runtime layer.

Enable via `ENABLED_MODULES=dentalClinic` (with `core` and `finance`).
Requires `HEALTH_DATA_MASTER_KEY` (base64, 32 bytes; `environment.validator.ts`): medical histories and the X-rays and photos patients upload are stored encrypted (SEC-06, D102).

## Key rules

- Free times come from the dentist's working hours at a location, inside its opening hours, minus closures, time off and other appointments (buffers included).
- The practitioner's `bookingVersion` is written in every booking, move and time-off transaction, so one slot is never booked twice.
- A staff user linked to a practitioner sees and acts on only that practitioner's appointments.
- Patient messages name the treatment only when the clinic opts in; a daily job removes patient details after the retention period.
- Card payments are "Coming soon" while finance's `CARD_PAYMENTS_AVAILABLE` is off (D190): `/patientPortal/payDeposit` answers `treatment_plan_card_payments_coming_soon`; the patient pays the deposit at the clinic, or by transfer to the clinic's `Company.bankAccount` (sent as the plan's `bankTransfer`, with the plan number as reference, only while a deposit is due), and staff record it with the plan's `recordPayment` action.
- A patient reviews a completed appointment once, from the emailed manage link (`POST /api/dentalClinic/clinicStorefront/manage/review`); it shows at once under their first name and last initial (D191). Staff never write, change or delete a review: the panel create is refused (`clinic_review_written_by_patient_only`), its words are not writable and the delete is refused; they can report one to the platform. The site reads the reviews (`/clinicStorefront/reviews`) and the portal's treatment cards show the clinic's average (D178).
- People report a treatment or a review to the platform from the clinic's site (D191): `moduleBootstrap.reportables` declares `dentalClinic.treatment` and `dentalClinic.review` (`domain/reports/dentalClinicReportables.ts`); a treatment or review the platform hides (`hiddenByPlatform`) leaves the portal, the clinic's site, online booking and every average.
- Privacy until the patient chooses (dental Round 1): a portal request's history hides the patient's name, email and account until they share their contact (`moduleBootstrap.auditTimelineMasks`, `domain/audit/inquiryAuditMask.ts`, D200), the medical-history signature is masked like the last name, the patient's file names become neutral (`image-4f3a2b.jpg`), and a clinic that declines, loses or is withdrawn from gives back the files (sent with the request and in chat) and the medical history. The request description and the conversation are health data (D201). A patient's own request cannot be deleted (`inquiry_patient_request_not_deletable`), a quote of a clinic the platform suspended or hid cannot be accepted (`treatment_plan_clinic_unavailable`), staff can book only for accounts already in the clinic (`appointment_customer_not_found`), and only online bookings or verified accounts may review (`clinic_review_not_eligible`, D202).
- No dead ends (dental Round 2): a quote of the clinic the patient already chose (the request is converted) is accepted like any other, by the patient or recorded by staff; a clinic's open quotes end when its request closes; a quote past its last day cannot be sent; an expired quote is renewed with Revise, and the patient can ask for a new one from the portal; the nightly quote job also reminds the patient once, three days before a quote ends (`quoteExpiring` email); a deposit staff record emails the patient once it is complete; switching estimate requests on needs the company's bank account (`clinic_setup_missing_bank_account`); the patient sees what happens next after accepting; an upload answers only the ask it was sent for, never the medical history, and a reply answers "other"; the picked clinics stay in the address through sign-in; the clinic moving or cancelling a stay emails the patient (`tripChanged`). Staff alerts go to the listed people, else the clinic's admins (`utilities/services/clinicAlertReceivers.ts`); an online request still unconfirmed after 2 hours reminds staff once (`APPOINTMENT_AWAITING_CONFIRMATION`) and is cancelled 2 hours before its start, with the patient emailed (`APPOINTMENT_NOT_CONFIRMED`, `utilities/cronJobs/pendingAppointmentJob.ts`, run with the reminders). An appointment still to come is cancelled, never deleted, and a location, treatment, dentist assignment or closure day that would strand one is refused (`utilities/services/upcomingAppointments.ts`).
- Quote desk (dental Round 3): the request list takes a `tab` (`INQUIRY_INBOX_TABS`: needs an answer, waiting for the patient, quoted, became patients, closed) and each unanswered request carries `answerBy` (its response target); a quote carries its request's status, `requestGroup` and name (masked until contact is shared), so its menus offer only what the server accepts; quote totals are one shared rule (armonia `helpers/planTotals.ts`) for the server and the form's running total; the quote PDF is in the request's language before a patient folder exists; answering the last ask returns a quoted request to "Quoted"; opening a request starts its review, and only answers the patient sees set "Usually answers in"; the assignee (`INQUIRY_ASSIGNED`) and the clinic (`INQUIRY_CONTACT_SHARED`) are alerted; the Patient Coordinator role books appointments, and a trip lists its stay's visits.
- Front desk (dental Round 4): an appointment can be marked `arrived` from two hours before its start (`arrived` action, a one-click button on the day view and the next step on the sheet) and then completed at any time (D203); a wrong email or phone is put right on the booking and the folder (`correctContact`); staff bookings take a picked folder's portal account, a new patient's language (`patientLanguage`) and refuse a double click (`appointment_already_booked`); `POST /api/dentalClinic/clinicDay/slots` lists free times with the staff rules for the booking form and the move dialog; a dentist linked to their profile sees only their own column of the day; the folder menu books a visit, writes a quote, plans a trip, or fills in the medical history with the patient (`POST /api/dentalClinic/patient/recordMedicalHistory`, health readers only); the patient select searches name, phone, email and number; the history names the staff member behind each step.

## Directory layout

```
dentalClinic/
├── api/dentalClinic/private/      # CRUD routes, @actions, day view, my appointments
├── api/dentalClinic/public/       # clinicStorefront (slots, book, manage, reviews)
├── database/moduleBootstrap.ts    # models, default roles, onAccountVerified (a verified account claims its guest appointments, P23.9), reportables (D191), auditTimelineMasks (D200)
├── database/schemas/<resource>/   # models, indexes, services, snippets, views
├── domain/notifications/          # staff alerts
├── utilities/                     # services, mappers, emails, cron jobs
└── workflows/                     # guestAppointmentClaim (appointments + folder + membership)
```

## Kafka

Every patient email goes through its own Kafka topic, one per kind, so it survives a restart and is retried (D188, BE-10). Kafka is optional: when core `publishEvent` returns `false` the email is sent in-process instead (`utilities/emails/patientEmailDispatch.ts`, called by `notifyPatient`, `notifyInquiryPatient` and `notifyRequestSent`).

| Topic keys (`KAFKA_TOPIC_<key>`, `KAFKA_CONSUMER_GROUP_<key>`) | Emails |
|---|---|
| `DENTAL_APPOINTMENT_{REQUESTED,CONFIRMED,RESCHEDULED,CANCELLED,REMINDER}_EMAIL` | Appointment emails (the reminder's text message is still sent in-process) |
| `DENTAL_INQUIRY_{REQUEST_SENT,INFO_REQUESTED,CLINIC_MESSAGE,DECLINED,QUOTE_RECEIVED,PLAN_ACCEPTED,DEPOSIT_PAID,TRIP_PLANNED}_EMAIL` | Estimate-request emails to portal patients |

`startDentalClinicKafkaConsumers` (`kafka/kafkaConsumer.ts`) runs one consumer per topic. Its 26 variables are required while Kafka is on, next to `HEALTH_DATA_MASTER_KEY` (`environment.validator.ts`).
