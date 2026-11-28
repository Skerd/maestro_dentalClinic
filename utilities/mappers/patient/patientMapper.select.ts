import type {ApiSelectDatum} from "armonia/src/modules/core/types/shared.types";
import type {IPatient} from "@dentalClinicModule/database/schemas/patient/patient";

export function patientsToSelect(patients: IPatient[]): ApiSelectDatum[] {
    return patients.map((patient) => ({
        value: patient._id.toString(),
        // The phone tells two people of the same name apart; the folder number when there is none (DS-06).
        label: `${patient.firstName} ${patient.lastName} · ${patient.phone || patient.number}`,
    }));
}
