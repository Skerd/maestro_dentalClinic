import type {ApiSelectDatum} from "armonia/src/modules/core/types/shared.types";
import type {IClinicService} from "@dentalClinicModule/database/schemas/clinicService/clinicService";

/** "Check-up · 30 min": staff picking a treatment see how long the visit takes (LV-04). */
export function clinicServicesToSelect(services: IClinicService[]): ApiSelectDatum[] {
    return services.map((service) => ({
        value: service._id.toString(),
        label: service.durationMinutes ? `${service.name} · ${service.durationMinutes} min` : service.name,
    }));
}
