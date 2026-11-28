import {registerCronHandler} from "@coreModule/cronjobs/registry/handlerRegistry";
import {runAppointmentReminders} from "@dentalClinicModule/utilities/cronJobs/appointmentReminderJob";
import {runPendingAppointmentFollowUp} from "@dentalClinicModule/utilities/cronJobs/pendingAppointmentJob";
import {runAppointmentRetention} from "@dentalClinicModule/utilities/cronJobs/appointmentRetentionJob";
import {runInquiryResponseAlerts} from "@dentalClinicModule/utilities/cronJobs/inquiryResponseAlertJob";
import {runAppointmentsToCloseAlert} from "@dentalClinicModule/utilities/cronJobs/appointmentsToCloseJob";
import {expirePlans, remindExpiringPlans} from "@dentalClinicModule/utilities/services/treatmentPlans";
import {CONSTANTS} from "@coreModule/environment";

export function registerDentalClinicCronHandlers(): void {
    registerCronHandler({
        code: "dentalClinic.reminders",
        handler: async (ctx) => {
            await runAppointmentReminders(ctx.company, ctx.logger);
            await runPendingAppointmentFollowUp(ctx.company, ctx.logger);
        },
        defaultJob: {
            name: "Appointment reminders",
            cronExpression: "0 */15 * * * *",
            priority: 10,
        },
    });

    registerCronHandler({
        code: "dentalClinic.retention",
        handler: async (ctx) => {
            await runAppointmentRetention(ctx.company, ctx.logger);
        },
        defaultJob: {
            name: "Appointment data retention",
            cronExpression: "0 30 3 * * *",
            priority: 5,
        },
    });

    registerCronHandler({
        code: "dentalClinic.appointmentsToClose",
        handler: async (ctx) => {
            await runAppointmentsToCloseAlert(ctx.company, ctx.logger);
        },
        defaultJob: {
            name: "Past appointments still open",
            cronExpression: "0 0 8 * * *",
            priority: 5,
        },
    });

    registerCronHandler({
        code: "dentalClinic.inquiryResponseAlerts",
        handler: async (ctx) => {
            await runInquiryResponseAlerts(ctx.company, ctx.logger);
        },
        defaultJob: {
            name: "Unanswered estimate requests",
            cronExpression: "0 5 * * * *",
            priority: 5,
        },
    });

    registerCronHandler({
        code: "dentalClinic.quoteExpiry",
        handler: async (ctx) => {
            const expired = await expirePlans(ctx.company);
            // The email is in the patient's own language; this is only the fallback for the job's own messages.
            const reminded = await remindExpiringPlans(ctx.company, CONSTANTS.DEFAULT_LANGUAGE ?? "en-US");
            ctx.logger.finish(`Quotes expired: ${expired}, patients reminded of quotes ending soon: ${reminded}`);
        },
        defaultJob: {
            name: "Expire quotes past their date and remind patients before",
            cronExpression: "0 15 2 * * *",
            priority: 5,
        },
    });
}
