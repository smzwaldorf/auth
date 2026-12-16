import { expect, it } from "vitest";
import { withLocale } from "./i18n.js";
import { editView, schoolDomainsView, usersListView } from "./views.js";
import type { SchoolDomains } from "../school-email.js";

it("shows the configured primary and every alias in both user views", () => {
  const domains: SchoolDomains = ["new.school.test", "former.school.test", "another.school.test"];
  const list = usersListView({ total: 0, rows: [] }, { q: "", role: "", kind: "", status: "", page: 1 }, domains);
  const form = editView(null, { domains });
  for (const html of [list, form]) {
    expect(html).toContain("Supported school email domains");
    expect(html.replace(/<[^>]*>/g, "")).toContain("@new.school.testPrimary@former.school.testAlias@another.school.testAlias");
    expect(html).not.toContain("@smzwaldorf.");
  }
  expect(form).toContain("We add @new.school.test to usernames.");
});

it("shows only the primary label when no aliases are configured", () => {
  const html = withLocale("zh-Hant", "/admin/users", () => schoolDomainsView(["school.test"]));
  expect(html).toContain("主要網域");
  expect(html).not.toContain("別名網域");
});
