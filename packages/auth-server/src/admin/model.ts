import { z } from "zod";
import { loginEmailInput, schoolEmailDomains } from "../school-email.js";
import { t } from "./i18n.js";

export const userInputFor = (primary: string) => z.object({
  displayName: z.string().trim().min(1).max(120),
  email: loginEmailInput(primary),
  status: z.enum(["active", "disabled"]),
  roles: z.array(z.enum(["admin", "teacher", "parent"])).min(1).max(3).transform(v => [...new Set(v)]),
  version: z.string().optional(),
});
export const userInput = userInputFor(schoolEmailDomains.parse(undefined)[0]);
export type UserInput = z.infer<typeof userInput>;
export class AdminError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 | 409 = 400) { super(message); }
}
export function protectSelf(actorId: string, targetId: string, input: UserInput) {
  if (actorId === targetId && (input.status !== "active" || !input.roles.includes("admin"))) {
    throw new AdminError(t("You cannot disable your own account or remove your admin role."), 403);
  }
}
