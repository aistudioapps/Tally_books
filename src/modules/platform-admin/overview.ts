import "server-only";
import { z } from "zod";

/**
 * "Is e-mail sign-up open?" for the Admin overview (D-062). The Auth server itself is the single switch (the Auth
 * dashboard when hosted, `GOTRUE_DISABLE_SIGNUP` locally): this reads its PUBLIC settings endpoint, `GET /settings`,
 * and reports `disable_signup`. Fail closed: any problem (the server is down, a non-200 answer, an unexpected shape,
 * a timeout) is reported as "closed" with `checked: false`, so the page can say it could not be confirmed instead of
 * guessing "open".
 */
export interface SignupStatus {
  state: "open" | "closed";
  /** False when the answer could not be read (the state is then the safe default, closed). */
  checked: boolean;
}

const settingsSchema = z.object({ disable_signup: z.boolean() });

export async function readSignupStatus(config: {
  baseUrl: string;
  apikey?: string;
  fetchImpl?: typeof fetch;
}): Promise<SignupStatus> {
  const doFetch = config.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${config.baseUrl.replace(/\/$/, "")}/settings`, {
      headers: config.apikey ? { apikey: config.apikey } : {},
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok) return { state: "closed", checked: false };
    const parsed = settingsSchema.safeParse(await response.json());
    if (!parsed.success) return { state: "closed", checked: false };
    return { state: parsed.data.disable_signup ? "closed" : "open", checked: true };
  } catch {
    return { state: "closed", checked: false };
  }
}
