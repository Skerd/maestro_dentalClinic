import type {ClientSession, Document} from "mongoose";
import {ObjectId} from "mongodb";

/**
 * Saves a record so its change history names who did it (TD-B293): a direct `save()` carries no actor, so the
 * history read "System" where a patient or staff member acted. The actor is the context's `auditUserId`, as for creates.
 */
export async function saveAs(doc: Document, ctx: {session?: ClientSession | null; auditUserId?: string | ObjectId}): Promise<void> {
    if (ctx.auditUserId) doc.$locals.auditUserId = typeof ctx.auditUserId === "string" ? new ObjectId(ctx.auditUserId) : ctx.auditUserId;
    await doc.save({session: ctx.session ?? undefined});
}
