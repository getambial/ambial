import { redirect } from "next/navigation";

import { listCompanies } from "@/server/companies";
import { getUser } from "@/server/session";

export default async function AppPage() {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const [company] = await listCompanies(user.id);
  redirect(company ? `/app/companies/${company.id}` : "/app/companies/new");
}
