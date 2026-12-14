import type { FormState } from "../../_components/form-ui";

/**
 * What a server action of a quotation, sales order or purchase order returns to the form that called it. `token` lets the form
 * add a helpful link (for example to Financial years). Plain data: nothing here touches the server.
 */
export interface DocumentActionState extends FormState {
  token?: string | null;
}

export const INITIAL_DOCUMENT_STATE: DocumentActionState = { error: null };
