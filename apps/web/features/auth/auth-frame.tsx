import { t } from "@/i18n";
import Link from "next/link";
import type { ReactNode } from "react";

import { AmbialLogo } from "@/components/brand/ambial-logo";
import { Panel } from "@/components/ui/panel";
import { Stage } from "@/components/ui/stage";

export function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-dvh bg-shell p-4 sm:p-6">
      <Stage className="grid min-h-[calc(100dvh-32px)] place-items-center px-6 py-12 sm:min-h-[calc(100dvh-48px)]">
        <div className="w-full max-w-[420px]">
          <Link href="/app" aria-label={t("auth.ambialHome")} className="mb-10 inline-block">
            <AmbialLogo width={132} />
          </Link>
          <Panel variant="floating" className="p-6 sm:p-8">
            {children}
          </Panel>
        </div>
      </Stage>
    </main>
  );
}
