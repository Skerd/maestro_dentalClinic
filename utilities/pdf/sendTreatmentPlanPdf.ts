import type {Response} from "express";
import {nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import type {ITreatmentPlan} from "@dentalClinicModule/database/schemas/treatmentPlan/treatmentPlan";
import {treatmentPlanToDTO} from "@dentalClinicModule/utilities/mappers/treatmentPlan/treatmentPlanMapper.dto";
import {generateTreatmentPlanPdf} from "./treatmentPlanPdf";

import {companyService} from "@coreModule/database/schemas/company/company.service";
import {patientService} from "@dentalClinicModule/database/schemas/patient/patient.service";
import {clinicInquiryService} from "@dentalClinicModule/database/schemas/clinicInquiry/clinicInquiry.service";
/**
 * Writes the plan's PDF to the response in the patient's language: their folder's, else the language their request was
 * written in, so a patient abroad never gets it in the staff member's language (DT-24). Before they share their
 * contact, the PDF names them as the clinic sees them ("Nina W.").
 */
export async function sendTreatmentPlanPdf(plan: ITreatmentPlan, res: Response, fallbackLanguage: string): Promise<void> {
    await plan.populate([{path: "currency", select: "name symbol abbreviation decimalPlaces"}]);
    const patientId = nestedEntityToRef(plan.patient);
    const inquiryId = nestedEntityToRef(plan.inquiry);
    const [company, patient, inquiry] = await Promise.all([
        companyService.findById(nestedEntityToRef(plan.company), {}, undefined, "name"),
        patientId ? patientService.findById(patientId, {}, undefined, "firstName lastName preferredLanguage") : null,
        !patientId && inquiryId ? clinicInquiryService.findById(inquiryId, {}, undefined, "contact contactShared") : null,
    ]);
    const contact = inquiry?.contact;
    const requestName = contact ? `${contact.firstName} ${inquiry.contactShared ? contact.lastName : `${contact.lastName.charAt(0)}.`}` : undefined;
    const buffer = await generateTreatmentPlanPdf({
        plan: treatmentPlanToDTO(plan),
        clinicName: company?.name ?? "",
        patientName: patient ? `${patient.firstName} ${patient.lastName}` : requestName,
        languageCode: patient?.preferredLanguage ?? contact?.preferredLanguage ?? fallbackLanguage,
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(`${plan.number}.pdf`)}"`);
    res.setHeader("Content-Length", buffer.length);
    res.send(buffer);
}
