import { z } from "zod";

const domain = z.string().trim().toLowerCase().pipe(z.hostname()).refine(value => value.includes("."));
export const schoolEmailDomains = z.preprocess(value => value === "" ? undefined : value,
  z.string().default("smzwaldorf.education,smzwaldorf.com"))
  .transform(value => value.split(","))
  .pipe(z.tuple([domain], domain))
  .refine(domains => new Set(domains).size === domains.length, "School domains must be distinct");

export type SchoolDomains = z.infer<typeof schoolEmailDomains>;

export function loginEmailInput(primary: string) {
  return z.string().trim().toLowerCase().min(1).max(254)
    .transform(value => value.includes("@") ? value : `${value}@${primary}`)
    .pipe(z.email().max(254));
}

// Inputs are normalized before lookup. Only an exact school domain has aliases.
export function loginAddresses(email: string, domains: SchoolDomains): string[] {
  const [local, host, extra] = email.split("@");
  if (!local || !host || extra !== undefined || !domains.includes(host)) return [email];
  return domains.map(domain => `${local}@${domain}`);
}
