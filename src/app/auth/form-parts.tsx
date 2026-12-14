/** Small pieces shared by the sign-up, forgot-password and reset-password forms. Static markup only. */

/** A field-level error, announced to assistive technology and tied to its control by `${id}-error`. */
export function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={`${id}-error`} role="alert" className="text-destructive text-xs">
      {message}
    </p>
  );
}

/** `aria-*` attributes for a control that may have an error under it. */
export function errorAttributes(id: string, message?: string) {
  return message ? { "aria-invalid": true as const, "aria-describedby": `${id}-error` } : {};
}

/** The page link style used under the forms (matches the sign-in page). */
export const LINK_CLASS = "text-primary font-medium underline underline-offset-2";
