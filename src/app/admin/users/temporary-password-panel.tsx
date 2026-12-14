import { Alert } from "@/components/ui/alert";

/**
 * The one-time temporary password, announced politely (`role="status"`). It is rendered from the Server Action's response
 * only: never stored, never in a URL, and gone when the person leaves or reloads the page.
 */
export function TemporaryPasswordPanel({ heading, password }: { heading: string; password: string }) {
  return (
    <Alert variant="success" role="status" className="space-y-2">
      <p className="font-semibold">{heading}</p>
      <p>
        Temporary password:{" "}
        <code
          data-testid="temporary-password"
          className="bg-card rounded border px-2 py-0.5 font-mono text-[15px] break-all select-all"
        >
          {password}
        </code>
      </p>
      <ul className="list-disc space-y-1 pl-5 text-[13px] leading-5">
        <li>Share it privately: in person or by phone, not in a group chat or a shared mailbox.</li>
        <li>It works once. When the person signs in with it, they must choose a new password straight away.</li>
        <li>This is the only time it is shown. It is not saved anywhere. If it is lost, issue a new one.</li>
      </ul>
    </Alert>
  );
}
