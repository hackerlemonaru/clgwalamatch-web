import { requireSession } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

export default async function OnboardingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requireSession("/onboarding");
  return <div className="pt-safe pb-safe flex flex-1 flex-col px-6">{children}</div>;
}
