import {ObjectId} from "mongodb";
import {BaseCrudService, CrudOptions} from "@coreModule/database/services/baseCrudService";
import Currency from "@coreModule/database/schemas/currency/currency";
import {apiValidationException} from "armonia/src/modules/core/helpers/exceptions";
import type {CurrencySimple} from "armonia/src/modules/core/dto/currency.dto";
import {currencyService} from "@coreModule/database/schemas/currency/currency.service";
import {CurrencySimpleSnippet} from "@coreModule/database/schemas/currency/currency.snippets";
import {mapSnippet, nestedEntityToRef} from "@coreModule/utilities/mappers/common.mapper";
import ClinicConfig, {IClinicConfig} from "./clinicConfig";

export class ClinicConfigService extends BaseCrudService<IClinicConfig, typeof ClinicConfig> {
    constructor() {
        super(ClinicConfig, "ClinicConfig");
    }

    /** The company's clinic settings, or null when the company never set up online booking. */
    async findForCompany(companyId: ObjectId, options: CrudOptions = {}): Promise<IClinicConfig | null> {
        return this.findOne({company: companyId}, {...options, withDeleted: false});
    }

    /**
     * The clinic's one currency, ready for display: treatment prices are in it, and new quotes and bookings copy it.
     * Refused (`clinic_currency_not_configured`) when the settings point at no currency.
     */
    async currencyOf(config: IClinicConfig, languageCode: string): Promise<CurrencySimple> {
        const id = nestedEntityToRef(config.currency);
        const found = id ? await currencyService.findById(id, {}, undefined, "name symbol abbreviation decimalPlaces") : null;
        const currency = mapSnippet<CurrencySimple>()(found, CurrencySimpleSnippet);
        if (!currency) throw apiValidationException("clinic_currency_not_configured", "", null, languageCode);
        return currency;
    }

    /** Each clinic's currency id and code, for the public directory's price filter (rows without a code left out). */
    async currenciesByCompany(companyIds: ObjectId[]): Promise<Map<string, {_id: string; abbreviation: string}>> {
        const rows = await ClinicConfig.find({company: {$in: companyIds}, deletedAt: null}).select("company currency").populate("currency", "abbreviation")
            .lean<{company: ObjectId; currency?: {_id: ObjectId; abbreviation?: string}}[]>();
        return new Map(rows.flatMap((row) => row.currency?.abbreviation
            ? [[String(row.company), {_id: String(row.currency._id), abbreviation: row.currency.abbreviation}] as const]
            : []));
    }

    /**
     * The company's clinic settings, created with defaults (public booking off, the
     * platform's first currency, D160) the first time staff open them.
     */
    async getOrCreateForCompany(companyId: ObjectId, options: CrudOptions = {}): Promise<IClinicConfig> {
        const existing = await this.findForCompany(companyId, options);
        if (existing) return existing;

        // The company's country's currency, else the first of the platform's list (D212, D160).
        const currency = await currencyService.defaultIdForCompany(companyId, {session: options.session});
        if (!currency) {
            throw apiValidationException("clinic_currency_not_configured", "", null, options.languageCode ?? "en-US");
        }

        try {
            return await this.create({company: companyId, currency}, options);
        } catch (err: unknown) {
            // Race: another request created the singleton — re-read.
            const raced = await this.findForCompany(companyId, options);
            if (raced) return raced;
            throw err;
        }
    }
}

export const clinicConfigService = new ClinicConfigService();
